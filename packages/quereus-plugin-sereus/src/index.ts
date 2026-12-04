export { connectToStrand } from './connect.js';
export { offlineControllerOf } from './offline-controllers.js';
export { applyAppSchema, checkAppSchema, type VersionedAppSchema } from './app-schema.js';
export { AppSchemaRefusedError, AppSchemaOutdatedError, appSchemaRefusalOf } from './app-schema-errors.js';
export { cohortOutOfSpaceOf } from './write-errors.js';
// Re-exported for the same reason the offline queue's error types below are: an app that depends on
// this package and not on `@optimystic/db-core` cannot otherwise name what `cohortOutOfSpaceOf`
// hands back. A type, not the class — apps ask the finder, never `instanceof`, since the error
// arrives wrapped.
export type { CohortOutOfSpaceError } from '@optimystic/db-core';
export { createEmptyCollections, type CollectionRegistrySource } from './empty-collections.js';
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
