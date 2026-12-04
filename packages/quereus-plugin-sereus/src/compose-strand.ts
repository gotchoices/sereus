import debug from 'debug';
import type { Database, VTablePluginInfo, FunctionPluginInfo, CollationPluginInfo, TypePluginInfo } from '@quereus/quereus';
import optimysticPlugin from '@optimystic/quereus-plugin-optimystic/plugin';
import type { SqlCommitDurabilityListener, CommitFullyHeldListener, OfflineConfig, OfflineMode, SqlBlobService } from '@optimystic/quereus-plugin-optimystic/plugin';
import type { Libp2p } from '@libp2p/interface';
import type { ICohortReachability, IRepo } from '@optimystic/db-core';
import type { IKVStore, NodeOptions, NodeStorage } from '@optimystic/db-p2p';
import type {
	StrandConnectionOptions, SereusPluginResult, StrandTransactor, Libp2pNodeWithRepo,
	StrandOfflineOptions, StrandOfflineController,
} from './types.js';
import { applyAppSchema, applyAppSchemaOrDefer, type AppSchemaApply, type VersionedAppSchema } from './app-schema.js';
import { AppSchemaVersionCheck } from './app-schema-version.js';
import type { PeerConnectEvents } from './app-schema-waits.js';
import { offlineControllers } from './offline-controllers.js';
import { STRAND_SCHEMA } from './strand-schema.js';
import { resolveStrandClusterSize, STRAND_CLUSTER_POLICY } from './cluster-size.js';
import { createEmptyCollections, type CollectionRegistrySource } from './empty-collections.js';

const log = debug('sereus:plugin:strand');
const timing = debug('sereus:plugin:strand:timing');

/** The schemas whose tables a strand founder gives a collection: strand membership, then the sApp's. */
const FOUNDED_SCHEMAS = ['Strand', 'App'] as const;

/**
 * Minimal interface for the CollectionFactory returned by the optimystic plugin.
 * We only need the methods this composition actually uses.
 */
interface CollectionFactory {
	/**
	 * `coordinatedRepo` is optional upstream, and left out for a client node (`NodeOptions.servesBlocks:
	 * false`), which holds no blocks: the transactor the factory then builds has no local store and
	 * sends every read and write to a remote coordinator.
	 */
	registerLibp2pNode(networkName: string, node: Libp2p, coordinatedRepo?: IRepo): void;
	/**
	 * Register the reachability gate for the transactor under `key` (`${transactor}:${keyNetwork}`),
	 * replacing the node's own, which the network transactor registers unless one is here first.
	 */
	registerCohortReachability(key: string, reachability: ICohortReachability): void;
	/** Releases the read caches and network watches; leaves every registered node running. */
	dispose(): Promise<void>;
	/** {@link dispose}, after stopping every registered node. */
	shutdown(): Promise<void>;
}

/**
 * Release a composition's hold on the optimystic plugin. The offline queue goes first: its drain
 * keeps timers and may have a submission in flight, which reports its commit through the bridge's
 * follower, so the bridge must outlive it (the plugin's own `dispose()` orders them the same way).
 * A queue `hydrate` restored before a failed composition is stopped here too. Then the transaction
 * bridge: its durability follower subscribes to the node's `StorageRepo`, and cadre-core keeps a
 * strand's node across a database rebuild, so a bridge never disposed stays subscribed once per
 * rebuild. Then the collection factory: a node the composition created is stopped with it; an
 * injected node is left running, because it belongs to the caller — cadre-core keeps a strand's
 * node up across a failed database build and retries the build on it.
 *
 * Disposes the queue and bridge itself rather than calling the plugin's `dispose()`, which would
 * release the factory a second time on the created-node path (`shutdown()` ends with the same
 * `dispose()`).
 */
async function releaseOptimysticPlugin(plugin: OptimysticPluginResult, createdNode: Libp2p | null): Promise<void> {
	await plugin.offline.dispose();
	// NOTE: the bridge's follower re-subscribes at the start of any transaction, so a write begun on
	// this `Database` after release (before its owner closes it) subscribes again and nothing
	// releases it. cadre-core awaits `db.close()` before releasing, so no write can begin; the leak
	// remains only for a host that releases first. If one shows it, have that host close first.
	plugin.txnBridge.dispose();
	const { collectionFactory } = plugin;
	if (!createdNode) {
		await collectionFactory.dispose();
		return;
	}
	await collectionFactory.shutdown();
	// Stopped again for a node created but not yet registered (a missing `coordinatedRepo`);
	// a second stop of a registered one is a no-op.
	await createdNode.stop();
}

/**
 * Result of registering the optimystic plugin. The published plugin signature
 * does not surface `collectionFactory` / `hydrate`, so this is the local shim
 * over what `@optimystic/quereus-plugin-optimystic/plugin` actually returns
 * (see its `plugin.ts` — `hydrate` delegates to `optimysticModule.hydrateCatalog`).
 */
interface OptimysticPluginResult {
	collectionFactory: CollectionFactory;
	vtables: VTablePluginInfo[];
	functions: FunctionPluginInfo[];
	collations?: CollationPluginInfo[];
	/**
	 * Hydrate Quereus's in-memory catalog from persisted optimystic vtab schemas.
	 * Must run BEFORE `apply schema App;` on a warm restart so the declarative
	 * diff sees the existing tables and skips re-emitting CREATE TABLE / CREATE
	 * INDEX for each persisted object. Idempotent; `{ tables: 0, indexes: 0 }`
	 * on cold start.
	 */
	hydrate: (db: Database) => Promise<{ tables: number; indexes: number }>;
	onCommitDurability: (listener: SqlCommitDurabilityListener) => () => void;
	onCommitFullyHeld: (listener: CommitFullyHeldListener) => () => void;
	/**
	 * Holds the durability follower's subscription to the node's `StorageRepo` (see
	 * {@link releaseOptimysticPlugin}) and the registry of every collection a table opened (see
	 * {@link createEmptyCollections}).
	 */
	txnBridge: { dispose(): void } & CollectionRegistrySource;
	/** The offline queue, constructed on every registration; idle until something is queued. */
	offline: OfflineMode;
	/**
	 * The blob service of the plugin's default network — this strand's, since a Sereus connection has
	 * exactly one. Constructed on every registration and resolves its backend on first use, so a
	 * connection whose app never puts or reads a blob opens no blob store.
	 */
	blobs: SqlBlobService;
	[key: string]: unknown;
}

/** Registration shape shared by the crypto and optimystic plugin results. */
interface PluginRegistrations {
	vtables?: VTablePluginInfo[];
	functions?: FunctionPluginInfo[];
	collations?: CollationPluginInfo[];
	/** Column types, such as the optimystic plugin's `blobref`. A table declaring one refuses to open where it is unregistered. */
	types?: TypePluginInfo[];
}

/**
 * Inline equivalent of `@quereus/quereus`'s `registerPlugin`, registering the same four
 * kinds (vtables, functions, collations, types). Used directly for the optimystic
 * result (so the composition can read `collectionFactory` off the same object),
 * and by the browser crypto strategy to keep the browser bundle from pulling a
 * duplicate `@quereus/quereus` next to the host's instance.
 */
export function applyRegistrations(db: Database, result: PluginRegistrations): void {
	for (const vtable of result.vtables ?? []) {
		db.registerModule(vtable.name, vtable.module, vtable.auxData);
	}
	for (const func of result.functions ?? []) {
		db.registerFunction(func.schema);
	}
	for (const collation of result.collations ?? []) {
		db.registerCollation(collation.name, collation.func, collation.normalizer);
	}
	for (const type of result.types ?? []) {
		db.registerType(type.name, type.definition);
	}
}

/** Context passed to the platform's node-creation strategy. */
export interface CreateNodeContext {
	networkName: string;
	bootstrapNodes: string[];
	fretProfile: 'edge' | 'core';
	/** libp2p listening port (Node TCP). Browser transports ignore it. */
	port: number;
	/**
	 * Resolved replication cluster size. Already defaulted — pass it to
	 * `createLibp2pNode` verbatim; omitting it falls back to Optimystic's own
	 * default of 10, which gates writes on any smaller party.
	 */
	clusterSize: number;
	/**
	 * The strand cluster policy, resolved here so no platform has to remember it.
	 * Pass it to `createLibp2pNode` verbatim.
	 *
	 * Omitting it does NOT fall back to something equivalent: Optimystic then computes
	 * its read-repair corroboration floor against `clusterSize` instead of against
	 * {@link STRAND_CLUSTER_POLICY}'s `assumedClusterSize`, which is a stricter demand
	 * than a two-machine strand can meet — so repair of a damaged block gives up where
	 * it would otherwise succeed. That is the same defect class that took the *control*
	 * network's e2e suite down before `42cd12c`; see `cluster-size.ts` for the reasoning
	 * written out in full.
	 */
	clusterPolicy: NonNullable<NodeOptions['clusterPolicy']>;
	/** Resolved persistent storage to back the node, if any. Pass it to `createLibp2pNode` verbatim. */
	storage?: NodeStorage;
}

/** Context passed to the platform's storage-resolution strategy. */
export interface ResolveStorageContext {
	strandId: string;
	resolvedTransactor: StrandTransactor;
	/** The storage the caller passed in `options.storage`, if any. */
	requestedStorage?: NodeStorage;
}

/**
 * Platform-specific seams the shared composition delegates to. Everything else
 * (transactor resolution, plugin config, registration, default vtab, hydrate,
 * schema apply, cleanup/shutdown) is identical across Node and browser and lives
 * in {@link composeStrand}.
 */
export interface StrandPlatform {
	/**
	 * Register the crypto plugin against `db`. Node uses `@quereus/quereus`'s
	 * `registerPlugin`; the browser inlines `applyRegistrations` to avoid bundling
	 * a second `@quereus/quereus`.
	 */
	registerCrypto(db: Database): void | Promise<void>;
	/**
	 * Resolve the persistent storage to use. Optional — when omitted the caller's
	 * `options.storage` is used verbatim (Node). The browser supplies this to
	 * default to IndexedDB so a reload survives.
	 */
	resolveStorage?(ctx: ResolveStorageContext): Promise<NodeStorage | undefined> | NodeStorage | undefined;
	/**
	 * The store to journal offline transactions in when `options.offline` names no `journal`.
	 * Called after {@link resolveStorage}, only when `options.offline` is given. Optional — when
	 * omitted, or when it answers `undefined`, the queue lives in memory (Node). The browser answers
	 * a store over the IndexedDB database it defaulted the strand's storage to.
	 */
	defaultOfflineJournal?(): IKVStore | undefined;
	/**
	 * Create a libp2p node. Called only when no node is injected and the
	 * transactor needs one. Node creates a TCP node via `@optimystic/db-p2p`;
	 * the browser creates a WebSockets + circuit-relay node via the `/rn` entry.
	 * Returns the created node (its `coordinatedRepo` is read by the composition).
	 */
	createNode(ctx: CreateNodeContext): Promise<Libp2p>;
}

/**
 * Whether a node stores none of its network's blocks — a client node, built
 * `NodeOptions.servesBlocks: false`, which registers no storage protocol service and so is left out
 * of every cohort, including its own view of itself.
 *
 * Tested `=== false` and nothing weaker: a node built by something other than `createLibp2pNode`
 * declares neither attachment, and `!node.servesBlocks` would read it as a client and compose a
 * remote-only transactor over it.
 */
function isClientNode(node: Libp2p): boolean {
	return (node as Libp2pNodeWithRepo).servesBlocks === false;
}

/**
 * The repo to register an injected node's coordinated writes under, and the refusal of the two
 * pairings that cannot be composed. `undefined` for a client node, which holds no blocks and so
 * coordinates none: the transactor Optimystic then builds has no local store and sends every read
 * and write to a remote coordinator.
 */
function injectedNodeRepo(node: Libp2p, coordinatedRepo: IRepo | undefined): IRepo | undefined {
	if (isClientNode(node)) {
		// A client holds no blocks, so a repo offered for one can only be another machine's: writing
		// through it would land the strand's blocks on a machine the strand does not think holds any.
		if (coordinatedRepo) {
			throw new Error('coordinatedRepo must not be provided with a client libp2pNode (servesBlocks: false)');
		}
		return undefined;
	}
	// Refused rather than left to the factory's `node.coordinatedRepo` default: a serving node that
	// reaches here without its repo was built wrong, and a remote-only transactor over it would read
	// and write correctly while storing nothing — the bug this check exists to catch.
	if (!coordinatedRepo) {
		throw new Error('coordinatedRepo is required when a block-serving libp2pNode is provided');
	}
	return coordinatedRepo;
}

/**
 * Connect a Quereus `Database` to a Sereus strand. This is the single shared
 * SQL-surface composition: `connectToStrand` (Node), `connectToStrandBrowser`
 * (browser), and `cadre-core`'s `StrandDatabase` all flow through here, so the
 * hydrate-before-apply fix and any future schema wiring land in one place.
 *
 * Steps: resolve transactor + storage, register crypto + optimystic plugins,
 * acquire (inject or create) the libp2p node, set optimystic as the default
 * vtab, hydrate the catalog, then apply the sApp schema.
 */
export async function composeStrand(
	db: Database,
	options: StrandConnectionOptions,
	platform: StrandPlatform,
): Promise<SereusPluginResult> {
	const {
		strandId,
		bootstrapNodes = [],
		port = 0,
		enableCache = true,
		fretProfile = 'edge',
		transactor = 'network',
	} = options;

	// Resolve (and validate) up front so a nonsense value fails before any plugin
	// registration or node creation has happened.
	const clusterSize = resolveStrandClusterSize(options.clusterSize);

	// The storage engine every write and read below goes through — see
	// `StrandConnectionOptions.transactor`. Named separately from the option so
	// the default is applied exactly once and reported on the result.
	const resolvedTransactor: StrandTransactor = transactor;

	const networkName = `strand-${strandId}`;
	log('Connecting to strand %s (network: %s, transactor=%s)',
		strandId, networkName, resolvedTransactor);

	// Resolve storage. Node passes `options.storage` through; the browser defaults to IndexedDB.
	// The resolved value feeds BOTH the local transactor's `storageFactory` and node creation, so
	// it must be decided up front (before pluginConfig is built). Handed on unwrapped: the read
	// cache in front of `blocks` is taken below us under a lease — by the node's `resolveStorage`
	// and by the Optimystic plugin's collection factory, each through upstream's `withReadCache`,
	// which shares one cache per backing store and passes a store already reporting `readCached`
	// straight through.
	const storage = platform.resolveStorage
		? await platform.resolveStorage({ strandId, resolvedTransactor, requestedStorage: options.storage })
		: options.storage;

	// 1-2. Register the crypto and optimystic plugins.
	const pluginResult: OptimysticPluginResult = await registerStrandPlugins(db, platform, {
		resolvedTransactor,
		networkName,
		enableCache,
		storage,
		offline: options.offline && strandOfflineConfig(strandId, options.offline, platform),
	});

	const { collectionFactory } = pluginResult;
	const offline: StrandOfflineController | undefined = options.offline && pluginResult.offline;
	if (offline) {
		offlineControllers.set(db, offline);
	}
	// Aborted by `shutdown`, so a deferred sApp schema apply still waiting settles `cancelled` and the
	// running App schema version check stops.
	const released = new AbortController();
	let appSchemaApply: AppSchemaApply | undefined;

	let createdNode: Libp2p | null = null;
	// The strand node, when there is one: a deferred sApp schema apply waiting for the cohort wakes on its connects.
	let peers: PeerConnectEvents | undefined;
	let hydrated: { tables: number; indexes: number } | undefined;

	try {
		// 3. Acquire the libp2p node. Skip only when this is the unit-test fake
		// transactor with no injected node — every real path needs a node.
		if (resolvedTransactor !== 'test' || options.libp2pNode) {
			let node: Libp2p;
			// Absent for an injected client node, which holds no blocks and so coordinates none.
			let coordinatedRepo: IRepo | undefined;

			if (options.libp2pNode) {
				node = options.libp2pNode;
				coordinatedRepo = injectedNodeRepo(node, options.coordinatedRepo);
				log('Using injected libp2p node (client=%s)', isClientNode(node));
			} else {
				// NOTE: this path takes the frozen policy whole, so it takes COHORT_READ_DEADLINE_MS
				// with no way to override it — `StrandConnectionOptions` has no counterpart to
				// cadre-core's `NetworkConfig.cohortQueryTimeoutMs` or `linkRoundTripMs`. Fine
				// today: every production strand comes up through cadre-core, which does thread
				// both, and this path is the plugin's own connect/e2e route, where the constant —
				// two link round trips at cadre's default declared link — is the right answer
				// anyway. If a plugin embedder ever needs a different deadline,
				// `strandClusterPolicy(clusterSize, { cohortQueryTimeoutMs: <ms> })` is the call to
				// reach for here.
				const created = await platform.createNode({ networkName, bootstrapNodes, fretProfile, port, clusterSize, clusterPolicy: STRAND_CLUSTER_POLICY, storage });
				createdNode = created;
				node = created;
				const repo = (created as Libp2pNodeWithRepo).coordinatedRepo;
				if (!repo) {
					throw new Error('coordinatedRepo not available on created libp2p node');
				}
				coordinatedRepo = repo;
				log('Created libp2p node (port: %d, fretProfile: %s, storage=%s)', port, fretProfile, !!storage);
			}
			peers = node;

			collectionFactory.registerLibp2pNode(networkName, node, coordinatedRepo);
			log('Registered libp2p node with collection factory');
		}

		// The caller's reachability gate, under the key the factory derives from the vtab args set
		// in step 4 (`${transactor}:${keyNetwork}`). Before hydrate, so no table opens on the node's
		// own gate first.
		if (options.cohortReachability) {
			collectionFactory.registerCohortReachability(`${resolvedTransactor}:libp2p`, options.cohortReachability);
			log('Registered the caller\'s cohort reachability gate for strand %s', strandId);
		}

		// 4. Set optimystic as default vtab so `declare schema` tables use it.
		db.setDefaultVtabName('optimystic');
		db.setDefaultVtabArgs({
			networkName,
			transactor: resolvedTransactor,
			keyNetwork: 'libp2p',
		});
		log('Set default vtab to optimystic (networkName=%s, transactor=%s)', networkName, resolvedTransactor);

		// 5. Hydrate Quereus's catalog from persisted optimystic vtab schemas
		// BEFORE applying the sApp schema. Without this, a warm restart diffs the
		// wrapped DDL against an empty catalog and re-emits CREATE TABLE / CREATE
		// INDEX for every persisted object — each round-tripping through optimystic
		// storage (the measured ~160s warm-start regression). No-op on first launch.
		const t0 = performance.now();
		hydrated = await pluginResult.hydrate(db);
		timing('[strand:%s] hydrate: %dms (tables=%d, indexes=%d)',
			strandId, Math.round(performance.now() - t0), hydrated.tables, hydrated.indexes);
		log('Hydrated catalog for strand %s (tables=%d, indexes=%d)', strandId, hydrated.tables, hydrated.indexes);

		// 6. Apply the strand membership/RBAC schema (`schemas/strand.qsql`,
		// embedded as STRAND_SCHEMA) UNCONDITIONALLY — every strand has membership
		// semantics whether or not an sApp schema is supplied. There are no
		// cross-schema references between `Strand` and `App`, so order is
		// irrelevant; apply `Strand` first for clarity. Because this runs AFTER
		// hydrate, a warm restart diffs the membership DDL against the already-
		// hydrated catalog and re-emits nothing (same fix as the sApp apply).
		//
		// This ticket only makes the tables present and their constraints active;
		// nothing here writes membership rows. Founder bootstrap (Header, founding
		// Manager/Member, invite/peer flows) is owned by the lifecycle ticket
		// `strand-membership-lifecycle-population`.
		//
		// NOTE: unlike step 7, this apply is not deferred behind the offline queue. Every `Strand`
		// table is tagged `"optimystic.offline" = 'network'`, so the only queued transactions that
		// write one are network-acknowledged commits waiting behind app transactions, and the only
		// change this schema has made since is a tag, which the queue does not refuse. If a
		// later strand schema changes how a table's rows are stored (an index, a column), this apply
		// can be refused by `QueuedEntriesBlockSchemaChangeError` the same way and needs step 7's path.
		// NOTE: nor is it deferred for the cohort. On a strand whose catalog lacks a table or column this
		// schema has (one founded before `AppSchemaVersion` or `Header.sAppSchemaVersion`), the apply writes
		// the catalog, so a member alone fails its connect until a peer is reachable
		// (docs/strands/app-schema.md → "Limits and accepted tradeoffs"). If strands founded before such a
		// change must open alone, give this apply step 7's cohort deferral.
		log('Applying Strand membership schema for strand %s', strandId);
		await db.exec(`
			declare schema Strand {
				${STRAND_SCHEMA}
			}
			apply schema Strand;
		`);
		log('Strand membership schema applied');

		// 7. Apply the sApp schema, if provided.
		//
		// SEAM: this and the Strand apply above are the single composition point
		// where strand-level declarative DDL is applied. Keep new schema wiring
		// here so it stays a one-location edit across Node, browser, and cadre-core.
		//
		// NOTE: neither apply is retried here — a failure releases this composition and throws,
		// and a later connect builds a fresh `Database` and re-hydrates from storage. A
		// failed apply is normally taken back whole (Quereus unwinds its migration steps
		// and verifies the catalog against a pre-apply fingerprint), so the next connect
		// diffs against the state the apply started from. The sApp schema is the one
		// supplied by the EMBEDDER, and the steps that DISCARD data — dropping a table,
		// dropping a column, narrowing a column's type — are irreversible to Quereus's
		// differ: once one has run, any later step that fails leaves the schema partially
		// migrated instead of restored. No schema in this repo evolves that way, so this
		// is a note for whoever first ships a migration that does.
		//
		// The exception: an apply refused by queued offline transactions, or because the strand's
		// cohort could not be reached, does not fail the connect, and is retried as the queue drains
		// or when a peer connects. See `applyAppSchemaOrDefer`, including what `db` holds meanwhile.
		//
		// The apply is gated on the App schema version the strand records (`Strand.AppSchemaVersion`,
		// declared in step 6): a lower version than recorded fails the connect with
		// `AppSchemaOutdatedError`, and a higher one is recorded before the apply. The founder bootstrap's
		// `createEmptyCollections` runs after this returns and skips that table, whose collection the
		// record committed. Once the apply lands, the version is checked while the connection runs
		// (`AppSchemaVersionCheck`, reported through `onAppSchemaSuperseded`).
		if (options.schema) {
			log('Applying sApp schema version %d for strand %s', options.schemaVersion, strandId);
			appSchemaApply = await applyAppSchemaOrDefer(
				db,
				{ schema: options.schema, schemaVersion: options.schemaVersion },
				{ queue: pluginResult.offline, peers },
				released.signal,
			);
		}
	} catch (err) {
		// Clean up resources if setup fails after partial initialization.
		offlineControllers.delete(db);
		await releaseOptimysticPlugin(pluginResult, createdNode);
		throw err;
	}

	const versionCheck = new AppSchemaVersionCheck(db, { peers, released: released.signal });
	if (appSchemaApply && options.schema) {
		versionCheck.afterApply(appSchemaApply.appSchema, options.schemaVersion);
	}

	// 8. Return result with hydrate counts, the commit-durability listeners, the founder's
	// empty-collection step + shutdown handler.
	// `shutdown` releases the plugin and stops the node only if this composition created it.
	return {
		vtables: [],
		functions: [],
		collations: [],
		hydrated,
		transactor: resolvedTransactor,
		onCommitDurability: listener => pluginResult.onCommitDurability(listener),
		onCommitFullyHeld: listener => pluginResult.onCommitFullyHeld(listener),
		createEmptyCollections: except => createEmptyCollections(db, pluginResult.txnBridge, FOUNDED_SCHEMAS, except),
		...(offline && { offline }),
		blobs: pluginResult.blobs,
		...appSchemaApply,
		onAppSchemaSuperseded: listener => versionCheck.onSuperseded(listener),
		applyAppSchema: app => applyToLiveConnection(db, app, versionCheck),
		async shutdown() {
			log('Shutting down strand connection %s', strandId);
			// NOTE: a deferred sApp schema apply already running is not awaited. A host that closes the
			// `Database` first (cadre-core) has stopped it there, and `appSchema` settles `failed`; for one
			// that does not, it runs on against the released plugin, Quereus unwinds it when it fails, and
			// `appSchema` settles `cancelled`. If that ever leaves a catalog write landing after close,
			// await `appSchema` here first.
			released.abort();
			offlineControllers.delete(db);
			await releaseOptimysticPlugin(pluginResult, createdNode);
			log('Strand connection %s shut down', strandId);
		},
	};
}

/**
 * `SereusPluginResult.applyAppSchema`: {@link applyAppSchema} on the live connection, then the version
 * check for `app.schemaVersion`. The check of the version the connection ran stops first, so this apply's
 * own record does not report it superseded, and starts again when the apply fails.
 */
async function applyToLiveConnection(db: Database, app: VersionedAppSchema, versionCheck: AppSchemaVersionCheck): Promise<void> {
	const previous = versionCheck.stop();
	try {
		await applyAppSchema(db, app);
	} catch (err) {
		if (previous !== undefined) {
			versionCheck.start(previous);
		}
		throw err;
	}
	versionCheck.start(app.schemaVersion);
}

/**
 * The Optimystic plugin's `offline` block for this strand: the caller's options, the platform's
 * journal when the caller named none, and the journal label, which the plugin refuses without one.
 */
function strandOfflineConfig(strandId: string, offline: StrandOfflineOptions, platform: StrandPlatform): OfflineConfig {
	const journal = offline.journal ?? platform.defaultOfflineJournal?.();
	return journal === undefined
		? { ...offline }
		: { ...offline, journal, journalLabel: strandJournalLabel(strandId) };
}

/**
 * The offline journal label for a strand. A label is `[a-z0-9_-]` and a strand id `[a-z0-9._-]`, so
 * `_` becomes `__` and `.` becomes `_d`: no two strand ids share a label, and two strands journaling
 * into one store keep their records apart.
 */
function strandJournalLabel(strandId: string): string {
	return `strand-${strandId.replaceAll('_', '__').replaceAll('.', '_d')}`;
}

/**
 * Steps 1-2 of {@link composeStrand}: register the crypto plugin, then the optimystic
 * plugin carrying this strand's transactor defaults.
 */
async function registerStrandPlugins(
	db: Database,
	platform: StrandPlatform,
	strand: {
		resolvedTransactor: StrandTransactor;
		networkName: string;
		enableCache: boolean;
		storage: NodeStorage | undefined;
		offline: OfflineConfig | undefined;
	},
): Promise<OptimysticPluginResult> {
	await platform.registerCrypto(db);
	log('Registered crypto plugin');

	// With persistent storage, hand the same stores to the plugin so DML and blob pieces persist on
	// the host backend rather than in memory.
	const pluginConfig: Record<string, unknown> = {
		default_transactor: strand.resolvedTransactor,
		default_key_network: 'libp2p',
		default_network_name: strand.networkName,
		enable_cache: strand.enableCache,
	};
	if (strand.storage) {
		const storage = strand.storage;
		// NOTE: the key name is load-bearing and nothing in the type system stands behind it.
		// `pluginConfig` is a `Record<string, unknown>` upstream reads by name, and a name it does not
		// know is ignored without a word — the `local` transactor then quietly keeps every write in a
		// memory store of its own. Pinned by every warm-restart case on the `local` transactor, since
		// each loses its second session's rows: `plugin.spec.ts` → "keeps its rows apart from the strand
		// table, and across a warm restart", and the two reopen cases in `local-transactor.e2e.spec.ts`.
		// Passed whatever the transactor, and inert on `network`: upstream's `resolveBlobBackend` takes
		// a registered node's own `blobs` (serving and client nodes both carry one), and that node got
		// this same storage through `NodeOptions.storage`, so nothing on that path asks this factory.
		// It is load-bearing on `test` with an injected node, where a blob store would otherwise be
		// built over memory beside real storage. One branch fewer, and "which transactors get the real
		// stores" stops being a question.
		// NOTE: "nothing on the `network` path asks this factory" holds because the node key upstream
		// derives from this config (`<default_network_name>:<port ?? 0>`) is the one
		// `registerLibp2pNode` stores a node under (`${networkName}:0`), and nothing here passes a
		// port. If a port is ever added to `pluginConfig`, the keys diverge, the factory IS asked, and
		// upstream builds a SECOND libp2p node over this same storage — two writers over one piece
		// store. Keep the port out, or key the two the same way.
		pluginConfig.storageFactory = () => storage;
	}
	// Putting and reading a blob BY FILE PATH, so a large value never crosses the JavaScript bridge
	// (docs/strands/blobs.md → "Putting and reading by file path"). `'verify'` imports natively and
	// then reads each imported piece back and hashes it here, which keeps the invariant that this
	// node checked every piece it stores — and that invariant is what makes a local read's unhashed
	// fast path sound. `'trust'` would trade exactly that for the store's native hash; the cost
	// `'verify'` avoids is the base64 crossing and the copy out of the host's file library, which is
	// where the measured time goes. Unconditional because what decides availability is the piece
	// store, not this setting: a store that cannot reach files answers no path access whatever the
	// mode says, and says which it got in one `blob:paths` log line. This setting reaches the blob
	// service of every transactor BUT `network`, whose service is the registered node's own: there the
	// mode comes from that node's `NodeOptions.blobs.paths`, which `connect.ts` and cadre-core's
	// `buildStrandRuntime` each set to the same `'verify'`.
	pluginConfig.blob_paths = 'verify';
	// NOTE: `cost_profile` is left at upstream's default, `distributed` on the network transactor. A
	// strand keeps each block on `DEFAULT_STRAND_CLUSTER_SIZE` machines, so in a larger party a read
	// can leave the machine; a smaller one pays planner overhead, never a wrong result.
	// NOTE: `networkCommitTimeoutMs` is left at upstream's default (five minutes); nothing was
	// measured to choose another. A network-acknowledged commit made while transactions are queued
	// (any `Strand` write, all of them tagged 'network') waits that long behind them holding
	// Quereus's execution lock. If that ever shows up as a frozen app, lower it for strands here.
	if (strand.offline) {
		pluginConfig.offline = strand.offline;
	}
	// The plugin's published signature is `Record<string, SqlValue>` but it also reads
	// `storageFactory` (a function reference) and `offline` (an object) from the same
	// map. Cast through unknown rather than widen the public type.
	const pluginResult = optimysticPlugin(
		db,
		pluginConfig as unknown as Parameters<typeof optimysticPlugin>[1],
	) as unknown as OptimysticPluginResult;
	applyRegistrations(db, pluginResult);
	log('Registered optimystic vtables and functions');
	return pluginResult;
}
