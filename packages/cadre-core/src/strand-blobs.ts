import type { StrandBlobService } from '@serfab/quereus-plugin-sereus';

/**
 * `StrandDatabase.blobs`: this strand's large values — the values a `blobref` column references,
 * which Optimystic keeps outside the row (`docs/strands/blobs.md`).
 *
 * The same `Pick` the plugin's own `StrandBlobService` is, re-stated over it rather than aliased, so
 * a method the plugin stops exporting is a compile error here instead of a silently narrower
 * surface. What each call promises is on the plugin's type.
 *
 * Listeners taken through `onProgress` and `onDurability` die with the database, as a
 * `StrandDatabase.watchTables` subscription does; a put or read already running at that moment is
 * not cancelled, and the pieces it flushed stay in this strand's piece store.
 */
export type StrandBlobs = Pick<StrandBlobService,
  'put' | 'pathAccess' | 'read' | 'stat' | 'fetch' | 'pin' | 'unpin' | 'onProgress' | 'onDurability'>;
