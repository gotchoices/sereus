import type { Database } from '@quereus/quereus';
import type { Libp2p } from '@libp2p/interface';
import type { ICohortReachability, IRepo, WriteDurability } from '@optimystic/db-core';
import type { IKVStore, NodeStorage } from '@optimystic/db-p2p';
import type { SqlCommitDurabilityListener, CommitFullyHeldListener, OfflineConfig, OfflineMode, SqlBlobService } from '@optimystic/quereus-plugin-optimystic/plugin';
import type { AppSchemaOutdatedError } from './app-schema-errors.js';
import type { VersionedAppSchema } from './app-schema.js';

/**
 * Which Optimystic transactor a strand connection commits through — a choice of
 * storage engine, nothing more. See {@link StrandConnectionOptions.transactor}.
 *
 * Deliberately a closed union, and narrower than what Optimystic's
 * `collection-factory.ts` accepts: that factory also switches on `'mesh-test'`
 * (its production transactor stack over a one-node mock mesh) and falls through
 * to a host-registered custom transactor for any other name. Neither is offered
 * here — `composeStrand`'s node gate special-cases only `'test'`, so
 * `'mesh-test'` would get a real libp2p node it does not want, and nothing in
 * this repo registers a custom transactor. A closed union lets `parseConfig`
 * reject a typo (`'locl'`) instead of handing it downstream; widen it (and the
 * node gate with it) when one of those values is actually needed.
 */
export type StrandTransactor = 'local' | 'network' | 'test';

/**
 * The sApp schema a connection applies, and its version: both or neither, so a schema cannot reach the
 * strand without the number its version gate compares (docs/strands/app-schema.md → "Every member on
 * the same schema version").
 */
export type StrandAppSchemaOptions =
	| {
		/** sApp schema DDL to apply, as the body of `declare schema App { … }`. */
		schema: string;
		/**
		 * Version of {@link schema}: a whole number of at least 1 the app raises with every change to it.
		 * The connect refuses with `AppSchemaOutdatedError` when the strand records a higher one.
		 */
		schemaVersion: number;
	}
	/** No sApp schema: a storage replica, or a connection to the strand's tables alone. */
	| { schema?: undefined; schemaVersion?: undefined };

export type StrandConnectionOptions = StrandConnectionBaseOptions & StrandAppSchemaOptions;

/** {@link StrandConnectionOptions} apart from the sApp schema. */
export interface StrandConnectionBaseOptions {
	/** UUID of the strand to connect to */
	strandId: string;
	/** Bootstrap multiaddrs for peer discovery */
	bootstrapNodes?: string[];
	/** sApp author public key */
	sAppId?: string;
	/** sApp version */
	sAppVersion?: string;
	/** libp2p listening port (default: 0 = random) */
	port?: number;
	/** Enable optimystic caching (default: true) */
	enableCache?: boolean;
	/** FRET profile (default: 'edge') */
	fretProfile?: 'edge' | 'core';
	/**
	 * Number of nodes Optimystic is told this strand's replication cluster should
	 * have. Ignored when {@link libp2pNode} is injected (the injected node was
	 * built with its own value). Every peer on the strand should use the same
	 * number — see `resolveStrandClusterSize`. Defaults to
	 * `DEFAULT_STRAND_CLUSTER_SIZE` (4 — the smallest breadth whose 0.75
	 * super-majority still commits with one holder offline).
	 */
	clusterSize?: number;
	/** Inject an existing libp2p node instead of creating one */
	libp2pNode?: Libp2p;
	/**
	 * The handle through which {@link libp2pNode} coordinates writes to the blocks it holds.
	 * Required with an injected node that serves blocks, and refused with one that does not
	 * (a client node, `NodeOptions.servesBlocks: false`, holds no blocks and so has none).
	 * Unused when no node is injected: a node this connection creates always serves blocks,
	 * and its repo is read off the node.
	 */
	coordinatedRepo?: IRepo;
	/**
	 * Every store this strand persists to, as one value: block revisions, the node-local records
	 * (blob records and ledgers, the clock's high-water mark, the node's in-flight agreement state)
	 * and the blob pieces. Open it in one call per platform — `fileNodeStorage(dir)`,
	 * `indexedDbNodeStorage(handle)`, `levelDbNodeStorage(handle)`, `sqliteNodeStorage(handle)`,
	 * or `memoryNodeStorage()` to mean memory. When provided:
	 *  - it is passed to `createLibp2pNode` as `storage`, so the libp2p data path uses all three,
	 *  - with `transactor: 'local'` it is also handed to the optimystic plugin as
	 *    `storageFactory: () => storage` so the local transactor persists DML on the same stores.
	 *
	 * The plugin treats `storage` as borrowed — it is NOT closed on `shutdown()`. Whoever opened it
	 * closes it, after `shutdown()` returns.
	 */
	storage?: NodeStorage;
	/**
	 * Which Optimystic transactor writes and reads go through (default
	 * `'network'`):
	 *
	 *  - `'network'` — transactions go through the strand's libp2p cohort. A node
	 *    that is alone coordinates for itself, so this works with one peer or
	 *    many; it is the only value an application should use.
	 *  - `'local'` — transactions go straight to this process's raw storage, no
	 *    peers consulted. For in-process tests and tooling; pair it with a
	 *    persistent {@link storage} to survive restart.
	 *  - `'test'` — Optimystic's in-memory fake. No libp2p node is created unless
	 *    one is injected. Unit tests only.
	 */
	transactor?: StrandTransactor;
	/**
	 * Turn on Optimystic's offline queue for this connection (docs/strands/writes.md → "Offline mode").
	 * Absent: no offline configuration reaches the plugin, and the result carries no
	 * {@link SereusPluginResult.offline}. Programmatic only — the SQL plugin config cannot carry it.
	 */
	offline?: StrandOfflineOptions;
	/**
	 * The gate this connection's offline queue and offline live reads ask, in place of the node's
	 * own `cohortReachability` (Optimystic's `docs/offline-sync.md` → "When to submit"). Registered
	 * with the collection factory before any table opens, so every table takes it. cadre-core passes
	 * a gate that also waits for the party's own machines (docs/strands/writes.md → "Waiting for the
	 * party's own machines"). Absent: the node's gate, or the always-open one on a transactor without a
	 * cohort.
	 */
	cohortReachability?: ICohortReachability;
}

/**
 * The Optimystic plugin's `offline` registration block (its README § "Offline mode"), less
 * `journalLabel`: the composition derives the label from the strand id (`strandJournalLabel`).
 * Without a `journal` the queue lives in memory, except where a platform defaults one (the browser
 * connect journals into the strand's IndexedDB database).
 */
export type StrandOfflineOptions = Omit<OfflineConfig, 'journalLabel'>;

/**
 * The application's handle on a strand connection's offline queue: the part of Optimystic's
 * `OfflineMode` an app calls. The class's other public methods are the plugin's internals.
 */
export type StrandOfflineController = Pick<OfflineMode,
	'enter' | 'exit' | 'isEntered' | 'whenDrained' | 'onStatus' | 'onQueueState' | 'queueState'
	| 'entries' | 'status' | 'discard' | 'outcomes' | 'acknowledge'>;

/**
 * The application's handle on a strand's large values — the part of Optimystic's `SqlBlobService`
 * an app calls (docs/strands/blobs.md → "The API"). A value a `blobref` column references is put
 * and read through this.
 *
 * The service is the SQL plugin's and not the libp2p node's (`node.blobs`): only this one carries
 * the pin discipline a SQL app depends on — a put is pinned under the transaction open when it
 * started, and the reference a commit stages is announced to the blob's cohort when that commit
 * lands. A put through `node.blobs` would take a pin nothing releases and announce nothing, so the
 * app would be writing references the rest of the party cannot resolve while leaking bytes here.
 *
 * It is the DEFAULT network's service (upstream's `plugin.blobs`), not `plugin.blobsFor(table)`:
 * that call exists because a host can bind its tables to several networks, and a Sereus strand
 * connection has exactly one (`strand-<id>`). There is nothing to key on the table here, so do not
 * add a `blobsFor` for symmetry.
 *
 * Three of upstream's methods are deliberately left out:
 *  - `announce` — the SQL layer announces every reference a commit stages, into the scope that
 *    table's reference tree names, and awaits the release before the commit returns. An app
 *    announcing by hand would take a second `owed` hold on a blob the commit already holds.
 *  - `pinsOf` and `listPins` — how the plugin's own reconciliation finds the pins it owes after a
 *    restart. They answer raw owner labels of this machine's records, which is not an app's unit.
 */
export type StrandBlobService = Pick<SqlBlobService,
	'put' | 'pathAccess' | 'read' | 'stat' | 'fetch' | 'pin' | 'unpin' | 'onProgress' | 'onDurability'>;

/** What a deferred sApp schema apply waits for (see {@link SereusPluginResult.appSchemaWaitingFor}). */
export type AppSchemaWait = 'queue' | 'cohort';

/**
 * How a connection's sApp schema apply ended (see {@link SereusPluginResult.appSchema}):
 *
 *  - `applied` — the schema is in place. `deferred` when the first apply was refused (by queued
 *    offline transactions, or because the strand's cohort could not be reached) and a later one landed.
 *  - `failed` — a deferred retry failed for another reason; the connection keeps the schema it had
 *    before.
 *  - `cancelled` — the connection shut down before a deferred retry landed.
 */
export type AppSchemaOutcome =
	| { state: 'applied'; deferred?: true }
	| { state: 'failed'; error: unknown }
	| { state: 'cancelled' };

export interface SereusPluginResult {
	vtables: [];
	functions: [];
	collations: [];
	/**
	 * Catalog-hydration counts from the warm-restart hydrate that runs before
	 * `apply schema App;`. On a cold start (empty storage) both are 0; on a warm
	 * restart they report the persisted tables/indexes the catalog was primed
	 * with — so a test can assert hydration actually ran. `undefined` only if
	 * composition threw before hydrate.
	 */
	hydrated?: { tables: number; indexes: number };
	/**
	 * The transactor this connection actually resolved to — the RESOLVED value,
	 * not the requested one, so a spec whose whole point is the arm it runs on can
	 * assert it rather than assume it. Equals `options.transactor` when one was
	 * given, `'network'` otherwise.
	 */
	transactor: StrandTransactor;
	/**
	 * Be told, after every commit on this connection that wrote something, who holds what it
	 * wrote. Called once per such commit, synchronously, before the commit returns. The Optimystic
	 * plugin's listener of the same name, passed through; what the report means is in that
	 * plugin's README § "A commit's durability". Returns an idempotent unsubscribe.
	 */
	onCommitDurability: (listener: SqlCommitDurabilityListener) => () => void;
	/**
	 * Be told once when a commit reported `followed` below full replication becomes held by
	 * every member of its cohort. Can fire inside the commit, right after its durability report.
	 * Followed commits live in memory: {@link shutdown} or a restart forgets them, and nothing
	 * fires for a forgotten one. Passed through like {@link onCommitDurability}.
	 */
	onCommitFullyHeld: (listener: CommitFullyHeldListener) => () => void;
	/**
	 * Commit an empty collection for every table declared in the `Strand` and `App` schemas that
	 * has none yet (main, index and unique-enforcement trees), and resolve to how many were
	 * committed. A founder calls it before its founding write, so a read of a table nobody has
	 * written is answered from local storage rather than by the cohort proving absence.
	 *
	 * `except` names qualified tables (`'Strand.Header'`) the caller is about to write, whose
	 * collections that write creates; every tree of those tables is left out. A name matching no
	 * declared table throws.
	 *
	 * Run it only while no other writer can reach this connection's `Database`: each collection's
	 * `sync()` commits whatever is staged in it, outside any SQL transaction.
	 */
	createEmptyCollections: (except?: readonly string[]) => Promise<number>;
	/** The offline queue's controller. Present only when {@link StrandConnectionOptions.offline} was given. */
	offline?: StrandOfflineController;
	/**
	 * This strand's large values: put a stream (or a file) and get a reference a `blobref` column can
	 * hold, read one back, ask what this machine holds of it. Always present — there is nothing to
	 * configure behind it, and nothing for an app to opt into: the backend behind it is resolved by
	 * the connect's own hydrate, whether or not the app ever puts or reads a blob.
	 *
	 * Listeners taken through `onProgress` and `onDurability` die with this connection.
	 */
	blobs: StrandBlobService;
	/**
	 * Present when {@link StrandConnectionOptions.schema} was given; never rejects. Resolves
	 * `{ state: 'applied' }` at once when the apply succeeded at connect. When queued offline
	 * transactions refused it, or the strand's cohort could not be reached, the connection comes up
	 * anyway and retries ({@link appSchemaWaitingFor}); this settles when a retry lands, fails
	 * otherwise, or {@link shutdown} runs first.
	 */
	appSchema?: Promise<AppSchemaOutcome>;
	/**
	 * What the connect-time apply waits for: `'queue'`, queued offline transactions (retried each time
	 * the queue drains), or `'cohort'`, the strand's members (retried when the strand node connects to
	 * a peer, and on a backoff). Present only when it was deferred.
	 */
	appSchemaWaitingFor?: AppSchemaWait;
	/** The queued transaction ids that refused the connect-time apply. Present only when the queue refused it. */
	appSchemaDeferredBy?: readonly string[];
	/**
	 * Be told once that another member has recorded a higher App schema version than the one this
	 * connection runs, as an `AppSchemaOutdatedError` naming both. This connection's writes can then
	 * erase what the newer version added, with no error anywhere, so the host must close the database
	 * (cadre-core stops the strand). Reported by a check that runs from when the `App` schema is applied
	 * until {@link shutdown} (docs/strands/app-schema.md → "A running member stops"), and by a deferred
	 * {@link appSchema} retry that finds the strand ahead. Never on a connection with no `App` schema. A
	 * listener added after the report is called at once. Returns an idempotent unsubscribe.
	 */
	onAppSchemaSuperseded: (listener: (error: AppSchemaOutdatedError) => void) => () => void;
	/**
	 * Apply an `App` schema to this live connection, as an app claiming a strand it serves as a storage
	 * replica does (cadre-core's `StrandDatabase.attachAppSchema`): the declaration, version gate and
	 * refusals of the connect-time apply, not deferred. Once it lands, the version check of
	 * {@link onAppSchemaSuperseded} runs for `app.schemaVersion`.
	 */
	applyAppSchema: (app: VersionedAppSchema) => Promise<void>;
	/** Shuts down the libp2p node and collection factory. Call when done. */
	shutdown: () => Promise<void>;
}

/**
 * A libp2p node as the composition reads it: the handles `createLibp2pNode` attaches that
 * matter here. Both fields are optional because neither is guaranteed on a node that reaches
 * `composeStrand`:
 *
 *  - a client node (`NodeOptions.servesBlocks: false`) declares `servesBlocks: false` and carries
 *    no `coordinatedRepo` at all — it stores no blocks, so there is nothing to coordinate writes to;
 *  - a node built by something other than `createLibp2pNode` carries neither field.
 *
 * Optimystic's own `FactoryNode` records the same reasoning. Read `servesBlocks === false`
 * explicitly, never `!servesBlocks`: the second treats a node that declares nothing as a client.
 * @internal
 */
export interface Libp2pNodeWithRepo extends Libp2p {
	coordinatedRepo?: IRepo;
	servesBlocks?: boolean;
}

/**
 * What {@link import('./compose-extension.js').connectToExtension} is asked for: one control
 * database extension — a party's own named, versioned set of tables, stored on the control network
 * its machines already share.
 *
 * Everything the extension runs on belongs to the party's control node: its libp2p node, that
 * node's coordinated repo, and through them the one raw store the control storage scope opened.
 * None of it is optional and none of it is built here, which is what keeps an extension's blocks
 * on exactly the machines the control database reaches.
 */
export interface ExtensionConnectionOptions {
	/** The extension id. The connect itself refuses one `assertExtensionId` rejects. */
	readonly extensionId: string;
	/** The control network name the extension's collections live on: `control-<partyId>`. */
	readonly networkName: string;
	/** The party id, registered as the SQL function `party_id()` on the extension database. */
	readonly partyId: string;
	/** The control node, and its coordinated repo. Both required: an extension never builds a node. */
	readonly libp2pNode: Libp2p;
	readonly coordinatedRepo: IRepo;
	/** The extension's `declare schema <extensionId> { … }` text, and the version it declares. */
	readonly schema: string;
	/**
	 * The version {@link schema} declares. Exactly one of the schema's tables must carry it as the
	 * `sereus.extensionSchemaVersion` tag, or the connect refuses
	 * (`extension-schema-version.ts`).
	 */
	readonly schemaVersion: number;
	/**
	 * The control scope's own key-value store, which the extension's offline queue journals into
	 * under the label `ext-<extensionId>`. Required — an extension's queue is always on, so it
	 * never runs in memory, and a `MemoryKVStore` here is refused
	 * (`ExtensionJournalNotDurableError`).
	 */
	readonly journal: IKVStore;
	/**
	 * The gate the queue asks in place of the node's own. Absent: the control node's own gate.
	 * Registered before any table opens, so every table takes it.
	 */
	readonly cohortReachability?: ICohortReachability;
	/**
	 * Asked once, after the catalog hydrate and BEFORE `apply schema`, only when this machine's
	 * catalog holds no table of this extension — a COLD apply, which runs `create table` and so
	 * invents this extension's collections. THROW to refuse the connect; the throw reaches the
	 * caller unwrapped, with the plugin released.
	 *
	 * It exists because a cold apply is the one step of a connect that can fork the extension:
	 * two machines that each invent the same empty collection while apart take it to the same
	 * revision with different content, and nothing heals that. The layer above refuses a cold
	 * apply while it can fork (`ExtensionManager` in `@serfab/cadre-core`); a warm apply invents
	 * nothing and is never asked.
	 */
	readonly refuseColdApply?: () => Promise<void>;
}

/**
 * An extension's write queue: a strand's, minus `enter` and `exit`.
 *
 * The composition enters the queue at the end of the connect and nothing may leave it. Two
 * machines that write one control-network collection while apart fork it, and a fork cannot be
 * healed (tickets/blocked/forked-control-collection-sync-livelocks.md), so a write made while this
 * machine is alone has to be journaled rather than committed — which is not a mode an application
 * gets to turn off. Leaving the two methods off the type is what says so where the next layer
 * reads it.
 */
export type ExtensionOfflineController = Omit<StrandOfflineController, 'enter' | 'exit'>;

/** The live handle on one control database extension, as `connectToExtension` returns it. */
export interface ExtensionConnection {
	/**
	 * The `Database` the connect composed — the same one it was given, carried here so an
	 * `ExtensionConnection` is a complete handle for the layer that keeps one per extension. Its
	 * owner closes it, and closes it BEFORE {@link shutdown}.
	 */
	readonly database: Database;
	/**
	 * The extension's offline queue, entered at the end of the connect and never left: a write made
	 * while the party's other machines are unreachable is journaled, not committed alone. Same
	 * app-facing surface a strand's queue has, minus the two methods that would leave it
	 * ({@link ExtensionOfflineController}).
	 */
	readonly offline: ExtensionOfflineController;
	/**
	 * Be told who holds each commit on this connection. A strand connection's listener of the same
	 * name ({@link SereusPluginResult.onCommitDurability}). For a queued transaction it is called
	 * when the queue commits it, before the `committed` status is delivered.
	 */
	onCommitDurability(listener: SqlCommitDurabilityListener): () => void;
	/** Be told once when a followed commit becomes held by its whole cohort ({@link SereusPluginResult.onCommitFullyHeld}). */
	onCommitFullyHeld(listener: CommitFullyHeldListener): () => void;
	/**
	 * Commit an empty collection for every table the extension declares, and every index and
	 * unique-enforcement tree of those tables, and resolve to how many were committed. Run at
	 * INSTALL only, with a sibling reachable, so a later read of a table nobody has written is
	 * answered from local storage rather than by the cohort proving absence.
	 *
	 * Run it only while no other writer can reach {@link database}: each collection's `sync()`
	 * commits whatever is staged in it, outside any SQL transaction. So {@link onCommitDurability}
	 * hears nothing of these commits: `onCommitted` is called after each one with who holds it, which
	 * is `undefined` when Optimystic could not say.
	 */
	createEmptyCollections(onCommitted?: (durability: WriteDurability | undefined) => void): Promise<number>;
	/**
	 * Release the offline queue, the transaction bridge and the collection factory's caches and
	 * watches. Leaves the control node running — it belongs to the party, not to this extension.
	 */
	shutdown(): Promise<void>;
}
