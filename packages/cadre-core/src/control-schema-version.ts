/**
 * control-schema-version.ts — the check `ControlDatabase.loadSchema` runs on a warm control
 * store after declaring the control schema and before applying it.
 *
 * `apply schema CadreControl` runs whatever DDL makes the hydrated catalog equal the declared
 * schema, and that apply is how a store written under an older control schema version is
 * migrated in place: between consecutive versions the difference is limited to statements the
 * optimystic module applies to a table's catalog record without rewriting a row, so running the
 * diff from a store at version K to this build's declaration runs each version's changes from
 * K+1 up to the build's, in order. The machinery that decides, from the stored version and the
 * pending DDL and before any of it runs, whether the apply may go ahead is schema-neutral and
 * lives in the SQL plugin (`schema-version-guard.ts`, shared with control database extensions);
 * this module is the control schema's arm of it — where the version lives, the baseline, and the
 * one typed error naming the reason an apply may not run.
 *
 * The same change classifier (`classifySchemaChange`) is what `control-schema-versions.spec.ts`
 * runs over each pair of consecutive control schema versions, so a schema edit that no store
 * could be migrated across fails when it is made. Where the version lives, when it changes and
 * what a new version may change: docs/cadre/control-schema.md → "Schema versions and migrations".
 *
 * The stored tag is the version of the last start that applied the schema to the store: the
 * apply's `alter table OwnerKey set tags (…)` persists since Optimystic 1.16.0, so after a
 * migrating start the store records this build's version. A store additively upgraded by a build
 * from before that still reads the version it was created under, which is harmless: the diff is
 * computed from the catalog, not from the number, and the number only has to tell a store that
 * a newer release migrated from one this build can migrate.
 */

import type { Database } from '@quereus/quereus';
import {
	declaredSchemaVersion,
	pendingSchemaChanges,
	refuseIncompatibleStore,
	type GuardedSchema,
	type PendingSchemaChange,
	type StoreIncompatibility,
	type StoreIncompatibilityReport
} from '@serfab/quereus-plugin-sereus';
import { CONTROL_SCHEMA_BASELINE_VERSION, CONTROL_SCHEMA_NAME, CONTROL_SCHEMA_VERSION_TAG } from './control-schema.js';
import { controlStorageScope } from './storage-scope.js';

/** The control table whose tags carry {@link CONTROL_SCHEMA_VERSION_TAG}. */
const VERSION_TABLE = 'OwnerKey';

/** The control schema as the shared guard reads it. */
const CONTROL_GUARDED_SCHEMA: GuardedSchema = {
	schemaName: CONTROL_SCHEMA_NAME,
	versionTable: VERSION_TABLE,
	versionTag: CONTROL_SCHEMA_VERSION_TAG,
	baselineVersion: CONTROL_SCHEMA_BASELINE_VERSION,
};

/**
 * Why a warm control store is refused, in the order the check decides them:
 *  - `newer-release`: the store records a version above this build's, so a newer release has
 *    migrated it (this machine before a downgrade, or another machine sharing its catalog
 *    lineage); this machine is the one to update.
 *  - `before-migrations`: the store records a version below {@link CONTROL_SCHEMA_BASELINE_VERSION}
 *    (written by 1.16.0 or earlier); it cannot be migrated and must be recreated.
 *  - `not-migratable`: a pending statement would rewrite or discard rows. Reachable only from a
 *    development or hand-made store, since the edit-time check refuses such a version.
 */
export type ControlStoreIncompatibility = StoreIncompatibility;

/** One row of `diff schema CadreControl`, classified. */
export type PendingControlSchemaChange = PendingSchemaChange;

/** A warm control store this build cannot apply its control schema to. */
export class ControlStoreIncompatibleError extends Error {
	readonly reason: ControlStoreIncompatibility;
	readonly partyId: string;
	/** The version the store records: the one its last migrating start declared; 0 = before versions were recorded. */
	readonly storeVersion: number;
	/** The version this build declares. */
	readonly buildVersion: number;
	/** The DDL the apply would have run, from `diff schema`; for diagnostics, not for parsing. */
	readonly pendingDdl: readonly string[];
	/** `controlStorageScope(partyId)`: the storage the embedder deletes to recreate (docs/cadre/control-schema.md). */
	readonly storageScope: string;

	constructor(
		reason: ControlStoreIncompatibility,
		partyId: string,
		storeVersion: number,
		buildVersion: number,
		pendingDdl: readonly string[]
	) {
		const storageScope = controlStorageScope(partyId);
		super(refusalMessage(reason, partyId, storeVersion, buildVersion, storageScope));
		this.name = 'ControlStoreIncompatibleError';
		this.reason = reason;
		this.partyId = partyId;
		this.storeVersion = storeVersion;
		this.buildVersion = buildVersion;
		this.pendingDdl = pendingDdl;
		this.storageScope = storageScope;
	}
}

/**
 * The message for each {@link ControlStoreIncompatibility}. Only the two recreate cases advise
 * recreating: a store a newer release migrated holds rows written since, and recreating it
 * would throw them away.
 */
function refusalMessage(
	reason: ControlStoreIncompatibility,
	partyId: string,
	storeVersion: number,
	buildVersion: number,
	storageScope: string
): string {
	const store = `The control store for party ${JSON.stringify(partyId)}`;
	const versions = `it records control schema version ${storeVersion}; this build declares ${buildVersion}`;
	const recreate = 'Run a release whose control schema matches the store, or recreate the control store ' +
		`(storage scope ${storageScope}) as docs/cadre/control-schema.md describes.`;
	switch (reason) {
		case 'newer-release':
			return `${store} was migrated by a newer release (${versions}). Update this app or node to that ` +
				'release or a later one; the store and its rows are intact.';
		case 'before-migrations':
			return `${store} was written before control schema migrations (${versions}; migrations start at ` +
				`version ${CONTROL_SCHEMA_BASELINE_VERSION}, and docs/cadre/control-schema.md says why earlier stores are not ` +
				`migrated), so this build cannot upgrade it in place. ${recreate}`;
		case 'not-migratable':
			return `${store} cannot be migrated to this build's control schema (${versions}): applying it would ` +
				`rewrite or discard stored rows. ${recreate}`;
	}
}

/**
 * Throw {@link ControlStoreIncompatibleError} when the declared control schema must not be applied
 * to the hydrated store; return having run nothing otherwise, and the apply then migrates the
 * store. Needs `declare schema CadreControl` to have run, and runs only `diff schema`, which
 * executes no DDL. Which stores are refused, and why each is: `refuseIncompatibleStore`.
 */
export async function refuseIncompatibleControlStore(db: Database, partyId: string): Promise<void> {
	await refuseIncompatibleStore(db, CONTROL_GUARDED_SCHEMA, (report: StoreIncompatibilityReport) =>
		new ControlStoreIncompatibleError(report.reason, partyId, report.storeVersion, report.buildVersion, report.pendingDdl));
}

/** The version the declared control schema carries on `OwnerKey`; 0 when it carries none. */
export function declaredControlSchemaVersion(db: Database): number {
	return declaredSchemaVersion(db, CONTROL_GUARDED_SCHEMA);
}

/**
 * The DDL `apply schema CadreControl` would run now, one entry per `diff schema` row, each
 * classified against the catalog `db` holds. Needs `declare schema CadreControl` to have run.
 */
export function pendingControlSchemaChanges(db: Database): Promise<PendingControlSchemaChange[]> {
	return pendingSchemaChanges(db, CONTROL_SCHEMA_NAME);
}
