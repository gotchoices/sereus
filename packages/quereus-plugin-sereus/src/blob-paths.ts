import type { BlobPathMode } from '@optimystic/db-p2p';

/**
 * The file-path mode every blob service Sereus configures is given: putting and reading a blob BY
 * FILE PATH, so a large value never crosses the JavaScript bridge (docs/strands/blobs.md →
 * "Putting and reading by file path").
 *
 * `'verify'` imports natively and then reads each imported piece back and hashes it here, which
 * keeps the rule that this machine has checked every piece it stores — and that rule is what makes
 * a local read's unhashed fast path sound. `'trust'` would trade exactly that for the store's
 * native hash; the cost `'verify'` already avoids is the base64 crossing and the copy out of the
 * host's file library, which is where the measured time goes.
 *
 * Passed unconditionally wherever it is passed, because what decides availability is the piece
 * store and not this setting: a store that cannot reach files answers no path access whatever the
 * mode says, and logs which it got in one `blob:paths` line.
 *
 * ONE constant rather than a literal per site: which blob service a connection ends up with depends
 * on its transactor — the SQL plugin's own on every transactor but `network`, the registered node's
 * on that one — and the two are configured in different places (`registerStrandPlugins`'
 * `blob_paths`, `connectToStrand`'s `NodeOptions.blobs`, and cadre-core's strand node). An app must
 * not get a different mode depending on which of them answered.
 */
export const STRAND_BLOB_PATH_MODE = 'verify' satisfies BlobPathMode;
