import debug from 'debug';
import type { Database } from '@quereus/quereus';
import optimysticPlugin from '@optimystic/quereus-plugin-optimystic/plugin';
import type { OfflineConfig } from '@optimystic/quereus-plugin-optimystic/plugin';
import type { Libp2p } from '@libp2p/interface';
import type { IRepo } from '@optimystic/db-core';
import type { IKVStore, NodeOptions, NodeStorage } from '@optimystic/db-p2p';
import type {
	StrandConnectionOptions, SereusPluginResult, StrandTransactor, Libp2pNodeWithRepo,
	StrandOfflineOptions, StrandOfflineController,
} from './types.js';
import { applyRegistrations, releaseOptimysticPlugin, type OptimysticPluginResult } from './optimystic-plugin.js';
import { applyAppSchema, applyAppSchemaOrDefer, type AppSchemaApply, type VersionedAppSchema } from './app-schema.js';
import { STRAND_BLOB_PATH_MODE } from './blob-paths.js';
import { AppSchemaVersionCheck } from './app-schema-version.js';
import type { PeerConnectEvents } from './app-schema-waits.js';
import { offlineControllers } from './offline-controllers.js';
import { STRAND_SCHEMA } from './strand-schema.js';
import { resolveStrandClusterSize, STRAND_CLUSTER_POLICY } from './cluster-size.js';
import { createEmptyCollections } from './empty-collections.js';

const log = debug('sereus:plugin:strand');
const timing = debug('sereus:plugin:strand:timing');

/** The schemas whose tables a strand founder gives a collection: strand membership, then the sApp's. */
const FOUNDED_SCHEMAS = ['Strand', 'App'] as const;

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
		// write one are network-acknowledged commits waiting behind app transactions. The queue refuses
		// only a change to how a table's rows are stored (an index, a column) while it holds such a
		// commit on that table; a tag, a check or a new table passes. The one stored change since the
		// tag, `Header.sAppSchemaVersion`, is on a table only the founding transaction writes. If a
		// later strand schema changes the storage of a table members go on writing, this apply can be
		// refused by `QueuedEntriesBlockSchemaChangeError` the same way and needs step 7's path.
		// NOTE: nor is it deferred for the cohort. On a strand whose catalog differs from this schema in
		// any way, a check included (one last opened by a release before the `NoReplace` rules), the apply
		// writes the catalog, so a member whose cohort is unreachable fails its connect until a peer returns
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
		// derives from this config (`<default_network_name>:<default_port ?? 0>`) is the one
		// `registerLibp2pNode` stores a node under (`${networkName}:0`), and nothing here sets
		// `default_port` (nor a per-table `port` in the default vtab args). If either ever carries a
		// port, the keys diverge, the factory IS asked, and upstream builds a SECOND libp2p node over
		// this same storage — two writers over one piece store. Keep the port out of both, or key the
		// two the same way.
		pluginConfig.storageFactory = () => storage;
	}
	// The blob service of every transactor but `network`, whose service is the registered node's own
	// and takes the same mode from `NodeOptions.blobs.paths` instead (`connect.ts`, and cadre-core's
	// `buildStrandRuntime`). Why this mode, and why one constant, is on {@link STRAND_BLOB_PATH_MODE}.
	pluginConfig.blob_paths = STRAND_BLOB_PATH_MODE;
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
