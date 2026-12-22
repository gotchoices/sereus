export { connectToStrand } from './connect.js';
export { offlineControllerOf } from './offline-controllers.js';
// Control database extensions (docs/cadre/control-replication.md): one party's own tables, stored
// on the control network its machines already share. cadre-core composes these; nothing else does.
export { connectToExtension, ExtensionSchemaMalformedError, ExtensionJournalNotDurableError } from './compose-extension.js';
// The extension id rule, beside the connect that turns an id into a Quereus schema name, a
// collection id segment and a journal label. cadre-core re-exports all three.
export { isValidExtensionId, assertExtensionId, InvalidExtensionIdError } from './extension-id.js';
export {
	EXTENSION_SCHEMA_VERSION_TAG,
	EXTENSION_SCHEMA_BASELINE_VERSION,
	ExtensionSchemaVersionError,
	ExtensionStoreIncompatibleError,
	type ExtensionSchemaVersionFault,
} from './extension-schema-version.js';
// The schema-version machinery both guarded schemas share — cadre-core's control arm, and an
// extension author's own edit-time check over consecutive versions of their schema, which is why
// `classifySchemaChange` is public (docs/cadre/control-schema.md → "Changing the schema").
export {
	classifySchemaChange,
	declaredSchemaVersion,
	pendingSchemaChanges,
	refuseIncompatibleStore,
	type GuardedSchema,
	type PendingSchemaChange,
	type SchemaChangeKind,
	type StoreIncompatibility,
	type StoreIncompatibilityReport,
} from './schema-version-guard.js';
// `party_id()`, the node-local party binding every control-schema CHECK reads. Registered by both
// compositions that apply a party-bound schema, so it has one definition.
export { registerPartyIdFunction } from './party-id-function.js';
export { applyAppSchema, checkAppSchema, type VersionedAppSchema } from './app-schema.js';
export { AppSchemaRefusedError, AppSchemaOutdatedError, appSchemaRefusalOf } from './app-schema-errors.js';
export { cohortOutOfSpaceOf } from './write-errors.js';
// Re-exported for the same reason the offline queue's error types below are: an app that depends on
// this package and not on `@optimystic/db-core` cannot otherwise name what `cohortOutOfSpaceOf`
// hands back. A type, not the class — apps ask the finder, never `instanceof`, since the error
// arrives wrapped.
export type { CohortOutOfSpaceError } from '@optimystic/db-core';
export { createEmptyCollections, declaredCollectionIds, type CollectionRegistrySource } from './empty-collections.js';
// The file-path mode a strand's blob services are configured with. Exported because a host that
// builds its own strand node (cadre-core does) configures one of those services itself.
export { STRAND_BLOB_PATH_MODE } from './blob-paths.js';
export {
	MIN_CLUSTER_SIZE,
	COHORT_READ_DEADLINE_MS,
	CONTROL_REPLICATION_BREADTH,
	CONTROL_CLUSTER_POLICY,
	DEFAULT_STRAND_CLUSTER_SIZE,
	STRAND_CLUSTER_POLICY,
	resolveStrandClusterSize,
	resolveRepairYardstick,
	controlClusterPolicy,
	strandClusterPolicy
} from './cluster-size.js';
export type {
	StrandConnectionOptions, StrandAppSchemaOptions, SereusPluginResult, StrandTransactor, StrandOfflineOptions, StrandOfflineController, StrandBlobService, AppSchemaOutcome, AppSchemaWait,
	ExtensionConnectionOptions, ExtensionConnection, ExtensionOfflineController,
} from './types.js';
// The vocabulary of a strand's large values (docs/strands/blobs.md). Re-exported for the same reason
// `CohortOutOfSpaceError` is: an app reads a reference out of a row as a plain `string` and needs it
// as a `BlobRef` to pass back in, and has to be able to name what a failed read threw — and it
// depends on this package, not on `@optimystic/db-core`.
export { isBlobRef, parseBlobRef, BlobRefError, BlobUnavailableError, BlobCorruptError, BlobImportError } from '@optimystic/db-core';
export type {
	BlobRef, BlobPutResult, BlobStat, BlobDurability, BlobPathAccess, BlobProgressEvent, BlobDurabilityEvent,
} from '@optimystic/db-core';
export type { SqlCommitDurability, CommitFullyHeld } from '@optimystic/quereus-plugin-optimystic/plugin';
export {
	OfflineCommitTimeoutError,
	QueuedEntriesBlockSchemaChangeError,
	EntryNotDiscardableError,
	UnknownEntryError,
	QueueDisposedError,
	OfflineJournalError,
} from '@optimystic/quereus-plugin-optimystic/plugin';
export type { QueuedTransactionStatus, OfflineModeState, CommitOutlook } from '@optimystic/quereus-plugin-optimystic/plugin';
