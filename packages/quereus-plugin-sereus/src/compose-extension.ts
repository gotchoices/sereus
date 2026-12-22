/**
 * compose-extension.ts — turn a bare Quereus `Database` into a control database **extension**:
 * one party's own named, versioned set of tables, stored as Optimystic collections on the control
 * network the party's machines already share.
 *
 * This is the extension counterpart of `compose-strand.ts`, and it is where all knowledge of the
 * Optimystic plugin's option names lives for extensions, as that module is for strands: cadre-core
 * calls {@link connectToExtension} and never reaches for `optimysticPlugin` itself.
 *
 * What makes it an extension rather than another strand: the libp2p node, its coordinated repo and
 * its storage all belong to the party's **control** node and are injected, never built here. The
 * extension's blocks therefore land in the one raw store the control scope opened, which is what
 * puts them on exactly the machines the control database reaches and nowhere else — the control
 * network's block catch-up enumerates that store with no collection, schema or database filter, so
 * it carries an extension's blocks without knowing they exist.
 *
 * Sereus stores and replicates an extension's tables and never reads them.
 */

import debug from 'debug';
import { Parser, registerPlugin, type Database } from '@quereus/quereus';
import cryptoPlugin from '@optimystic/quereus-plugin-crypto/plugin';
import optimysticPlugin from '@optimystic/quereus-plugin-optimystic/plugin';
import { MemoryKVStore, type IKVStore } from '@optimystic/db-p2p';
import type { ExtensionConnection, ExtensionConnectionOptions } from './types.js';
import { applyRegistrations, releaseOptimysticPlugin, type OptimysticPluginResult } from './optimystic-plugin.js';
import { registerPartyIdFunction } from './party-id-function.js';
import { assertExtensionId } from './extension-id.js';
import { createEmptyCollections } from './empty-collections.js';
import { refuseIncompatibleExtensionStore } from './extension-schema-version.js';
import { isWarmStore } from './schema-version-guard.js';

const log = debug('sereus:plugin:extension');

/** An extension journal's label is `ext-<id>`; the id charset has nothing a label has to escape. */
const JOURNAL_LABEL_PREFIX = 'ext-';

/** An extension schema text that is not one `declare schema <extensionId> { … }` statement. */
export class ExtensionSchemaMalformedError extends Error {
	readonly extensionId: string;

	constructor(extensionId: string, found: string) {
		super(
			`The schema text for extension ${JSON.stringify(extensionId)} must be exactly one ` +
			`\`declare schema ${extensionId} { … }\` statement; found ${found}. The schema name IS the extension id, ` +
			'because that id is also a segment of every collection id the extension stores under, and the connect ' +
			'runs its own `apply schema`.'
		);
		this.name = 'ExtensionSchemaMalformedError';
		this.extensionId = extensionId;
	}
}

/**
 * An extension asked to journal into a store that does not survive the process.
 *
 * Refused rather than quietly run on a memory queue: an extension's queue is always on (see
 * {@link connectToExtension}), so every write made while the party's other machines are
 * unreachable is acknowledged to the application out of the journal. An acknowledgement a process
 * exit loses breaks the promise that local commit makes, so an embedder whose control storage is
 * in memory cannot run extensions at all.
 */
export class ExtensionJournalNotDurableError extends Error {
	readonly extensionId: string;

	constructor(extensionId: string) {
		super(
			`Extension ${JSON.stringify(extensionId)} cannot journal offline writes into a MemoryKVStore: its offline ` +
			'queue is always on, so a write made while the party\'s other machines are unreachable is acknowledged out ' +
			'of the journal, and a journal lost with the process breaks that acknowledgement. Give the control scope ' +
			'persistent storage, or do not install extensions on this machine.'
		);
		this.name = 'ExtensionJournalNotDurableError';
		this.extensionId = extensionId;
	}
}

/**
 * Connect a Quereus `Database` to one control database extension, and return the handle the layer
 * above keeps: the database, its offline queue, the install-time empty-collection step, and the
 * release.
 *
 * Steps, mirroring {@link import('./compose-strand.js').composeStrand}: check the schema text,
 * register the crypto and optimystic plugins, register `party_id()`, register the caller's
 * reachability gate and the control node, route the default vtab to optimystic, hydrate the
 * catalog, narrow it to this extension's own schema and let the caller refuse a cold apply
 * ({@link narrowCatalogToExtension}, {@link ExtensionConnectionOptions.refuseColdApply}), declare
 * the extension's schema, refuse a store this build must not apply it to, apply it — and only then
 * enter the offline queue.
 *
 * `options.extensionId` is checked here ({@link assertExtensionId}), not merely assumed valid: by
 * the time the id has reached the plugin config it is a Quereus schema name, a segment of every
 * collection id and part of the journal label, and nothing downstream would name the id as the
 * fault. The connect also checks that the supplied schema declares that id.
 *
 * NOTE: this builds whatever it is asked for, including a second connection for an extension id
 * already connected on the same node. One instance per id on one machine is the next layer's rule
 * (cadre-core's node-level extension registry), not this one's — do not assume it has been
 * enforced below you.
 *
 * NOTE: the caller owns `db` and closes it, as it does for `connectToStrand`. Close it BEFORE
 * calling `shutdown()`: a write begun on a released plugin re-subscribes the transaction bridge's
 * durability follower and nothing releases it (`releaseOptimysticPlugin`).
 */
export async function connectToExtension(
	db: Database,
	options: ExtensionConnectionOptions
): Promise<ExtensionConnection> {
	const { extensionId, networkName, partyId, libp2pNode, coordinatedRepo, schema, schemaVersion, journal, cohortReachability, refuseColdApply } = options;

	// Up front, so an unusable id, a declaration that is not this extension's, or a journal that
	// cannot keep an acknowledgement fails before any plugin registration has happened.
	assertExtensionId(extensionId);
	refuseForeignSchemaText(extensionId, schema);
	refuseVolatileJournal(extensionId, journal);

	log('Connecting extension %s on network %s (schema version %d)', extensionId, networkName, schemaVersion);
	await registerPlugin(db, cryptoPlugin);

	const pluginResult = optimysticPlugin(db, {
		default_transactor: 'network',
		default_key_network: 'libp2p',
		default_network_name: networkName,
		enable_cache: true,
		// Every member of the party holds every control block, so an extension read answers from this
		// machine's own replica — the same reason `ControlDatabase` sets it. Left unset, the `network`
		// transactor would price these tables as `distributed`.
		cost_profile: 'localDisk',
		offline: {
			journal,
			journalLabel: `${JOURNAL_LABEL_PREFIX}${extensionId}`,
			// Load-bearing, and there is deliberately no way to turn it off. Two machines that write one
			// control-network collection while apart fork it, and a fork cannot be healed
			// (tickets/blocked/forked-control-collection-sync-livelocks.md), so a write made while this
			// machine is alone must be journaled rather than committed on its own.
			allowSoloCommit: false,
		},
		// No `storageFactory`: the node already has its storage, and an extension MUST use the same one
		// or its blocks land where the control network's catch-up cannot see them. No `default_port`
		// either, and no per-table `port` in the default vtab args below — the node key upstream derives
		// from this config (`<default_network_name>:<default_port ?? 0>`) has to match the `${networkName}:0`
		// that `registerLibp2pNode` writes, or the factory is asked for a node and builds a SECOND libp2p
		// node over this same storage (`registerStrandPlugins` in `compose-strand.ts` argues it in full).
		// The plugin's published signature is `Record<string, SqlValue>` but it reads `offline` (an object)
		// from the same map, so cast through unknown rather than widen the public type.
	} as unknown as Parameters<typeof optimysticPlugin>[1]) as unknown as OptimysticPluginResult;

	// Everything from here on releases the plugin if it throws, so a failed connect leaves no queue
	// timer, no bridge subscription and no read cache behind on the party's control node.
	try {
		applyRegistrations(db, pluginResult);

		// Before hydrate: a warm restart parses the persisted CHECK text, and an extension schema's
		// checks can bind the party through `party_id()` the way the control schema's do.
		registerPartyIdFunction(db, partyId);

		const { collectionFactory } = pluginResult;
		// The caller's reachability gate, under the key the factory derives from the vtab args set below
		// (`${transactor}:${keyNetwork}`). Before hydrate, so no table opens on the node's own gate first.
		if (cohortReachability) {
			collectionFactory.registerCohortReachability('network:libp2p', cohortReachability);
		}
		collectionFactory.registerLibp2pNode(networkName, libp2pNode, coordinatedRepo);

		// Network-back the extension's tables. Its declaration carries no per-table `using optimystic(...)`,
		// so storage is chosen by the database's DEFAULT vtab; without these two calls the tables fall back
		// to Quereus's in-memory vtab and never reach the party's machines.
		db.setDefaultVtabName('optimystic');
		db.setDefaultVtabArgs({ networkName, transactor: 'network', keyNetwork: 'libp2p' });

		// Hydrate the catalog from persisted optimystic vtab schemas BEFORE the declare/apply pair, so a
		// warm reconnect diffs the extension's DDL against the already-present tables and re-emits
		// only its views and assertions, which the hydrate does not restore and which store nothing.
		// No-op on a cold store (`{ tables: 0, indexes: 0 }`).
		const hydrated = await pluginResult.hydrate(db);
		log('Hydrated extension %s (tables=%d, indexes=%d)', extensionId, hydrated.tables, hydrated.indexes);
		// The hydrate's catalog is the Optimystic plugin's ONE catalog tree per network
		// (`tree://optimystic/schema`), which on a control network also holds every
		// `CadreControl` table's record — so a bare hydrate puts the party's whole control
		// schema into this extension's `Database`. Dropped here, before anything can run a
		// statement, so an extension's SQL reaches its own tables and nothing else: the
		// control tables are the control database's to write, under its write lock and its
		// own queue-free connection (docs/cadre/extensions.md → "What an extension is").
		narrowCatalogToExtension(db, extensionId);
		// A cold apply is the fork hazard, so the layer above gets to refuse it here — after the
		// hydrate, which is what answers "cold", and before the apply that would invent the
		// collections. A warm apply creates no collection and is never asked. `isWarmStore` is the same
		// predicate `refuseIncompatibleExtensionStore` below judges a store by, asked earlier.
		if (!isWarmStore(db, extensionId)) {
			await refuseColdApply?.();
		}

		// Declaring runs no DDL; it only records the declaration the check and the apply both read. The
		// apply below is also the MIGRATION of a warm store written under an older version of this
		// extension's schema, so a store it must not touch is refused here, before it runs anything.
		await db.exec(schema);
		await refuseIncompatibleExtensionStore(db, extensionId, schemaVersion);
		// NOTE: an apply refused by queued offline transactions (`QueuedEntriesBlockSchemaChangeError`)
		// fails the connect, so an extension whose schema CHANGED while writes were still queued cannot
		// open until the queue drains. Unreachable on a first version, which has nothing to change, and
		// `composeStrand`'s step 7 (`applyAppSchemaOrDefer`) is the machinery to copy if a released
		// extension ever ships a version that changes how a table's rows are stored.
		//
		// NOTE: this writes the extension's table records into the network's ONE catalog collection,
		// the same one the control database's own `apply schema` writes (`narrowCatalogToExtension`).
		// No overlap today: the control apply runs inside the control database's bring-up, before any
		// extension can be opened, and an extension is opened on demand afterwards. If a control
		// schema migration ever runs on a node with an extension open, the two applies can conflict
		// on that collection and one will have to retry.
		await db.exec(`apply schema ${extensionId};`);
		log('Applied schema for extension %s', extensionId);

		// Enter the queue LAST, and never leave it. The apply above had to reach the network, exactly as
		// a strand founder's bootstrap runs before `StrandDatabase.applyOfflineMode()`.
		// `createEmptyCollections` may still run after the connect returns: it commits through
		// `Collection.sync()` outside any SQL transaction, which the queue does not intercept.
		pluginResult.offline.enter();
		log('Extension %s entered offline mode', extensionId);
	} catch (err) {
		await releaseOptimysticPlugin(pluginResult, null);
		throw err;
	}

	return {
		database: db,
		offline: pluginResult.offline,
		onCommitDurability: listener => pluginResult.onCommitDurability(listener),
		onCommitFullyHeld: listener => pluginResult.onCommitFullyHeld(listener),
		createEmptyCollections: onCommitted => createEmptyCollections(db, pluginResult.txnBridge, [extensionId], [], onCommitted),
		async shutdown() {
			log('Shutting down extension %s', extensionId);
			// The queue first, then the transaction bridge, then the collection factory's `dispose` — never
			// its `shutdown`, which would stop the party's control node. See `releaseOptimysticPlugin`.
			await releaseOptimysticPlugin(pluginResult, null);
		},
	};
}

/**
 * Drop every schema the catalog hydrate put into `db` that is not `extensionId`'s.
 *
 * The Optimystic plugin keeps one catalog tree per network and lists every table in it, so
 * hydrating an extension over a party's control network also hydrates `CadreControl` — removed
 * here so an extension's SQL cannot read or write the control tables (it would do so outside the
 * control write lock and through the extension's own always-on offline queue). Nothing is deleted
 * from storage: `removeSchema` is Quereus's DETACH, over this `Database`'s in-memory catalog, and
 * the records stay where the control database wrote them.
 *
 * The id is lowercase by {@link assertExtensionId}, which the connect above runs first, and a
 * `Schema`'s own `name` is always the lowercased one — so comparing the two directly is safe.
 *
 * NOTE: the hydrate registers ONE Optimystic connection with the `Database`, named after the first
 * table it hydrated (`registerBridgeConnection` upstream), which on a party with a control
 * database is a `CadreControl` table; the extension's own first touch then registers a second
 * rather than adopting it, and each extra registered connection adds an empty begin and commit to
 * every later transaction (upstream's note on `OptimysticVirtualTableConnection.commit` prices
 * it). That registration happens inside the hydrate, BEFORE this narrowing, so the cost is the
 * same whether or not the foreign schemas are dropped — removing this would not recover it. The
 * fix, if an extension's commit cost ever matters, is upstream: hydrate one schema rather than
 * registering around the whole catalog.
 */
function narrowCatalogToExtension(db: Database, extensionId: string): void {
	const foreign = [...db.schemaManager._getAllSchemas()]
		.map((schema) => schema.name)
		// `main` and `temp` are Quereus's own and cannot be detached; the extension's is the point.
		.filter((name) => name !== 'main' && name !== 'temp' && name !== extensionId);
	for (const name of foreign) {
		db.schemaManager.removeSchema(name);
		log('Extension %s: dropped hydrated schema %s from its catalog', extensionId, name);
	}
}

/**
 * Refuse a schema text that is not exactly one `declare schema <extensionId> { … }`.
 *
 * The text comes from the application, so getting it wrong is the likely mistake: a declaration
 * under another name would give the extension a second Quereus schema whose tables store under
 * collection ids this extension does not own, and `apply schema <extensionId>` would then find
 * nothing to apply. A second statement in the text would be run unchecked by the `db.exec` that
 * declares — before the store guard has had its say.
 */
function refuseForeignSchemaText(extensionId: string, schema: string): void {
	const statements = new Parser().parseAll(schema);
	const [declaration] = statements;
	if (statements.length !== 1) {
		throw new ExtensionSchemaMalformedError(extensionId, `${statements.length} statements`);
	}
	if (declaration.type !== 'declareSchema') {
		throw new ExtensionSchemaMalformedError(extensionId, `a \`${declaration.type}\` statement`);
	}
	// Compared EXACTLY, not case-insensitively, even though Quereus itself resolves a schema name
	// without regard to case. The casing leaves Quereus: the optimystic vtab files each table under
	// `default/<schemaName>/<table>` with the catalog's own spelling and compares collection ids as
	// exact strings, so `declare schema Notes` for extension `notes` would store at
	// `default/Notes/Note` while a sibling machine spelling it `notes` stored at
	// `default/notes/Note` — one extension, two collection trees, with nothing reporting a
	// difference. An id is lowercase-only, so demanding the declaration spell it costs an
	// application nothing. The name is optional in the AST (a `declare schema` with none declares
	// the database's default schema), which is not this extension's either.
	const { schemaName } = declaration;
	if (schemaName !== extensionId) {
		throw new ExtensionSchemaMalformedError(
			extensionId,
			schemaName === undefined ? 'a declaration naming no schema' : `a declaration of schema ${JSON.stringify(schemaName)}`
		);
	}
}

/** Refuse a journal the process owns rather than the device — see {@link ExtensionJournalNotDurableError}. */
function refuseVolatileJournal(extensionId: string, journal: IKVStore): void {
	if (journal instanceof MemoryKVStore) {
		throw new ExtensionJournalNotDurableError(extensionId);
	}
}
