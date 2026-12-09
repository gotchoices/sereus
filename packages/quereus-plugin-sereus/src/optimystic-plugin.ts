/**
 * optimystic-plugin.ts — what `@optimystic/quereus-plugin-optimystic/plugin` actually hands back,
 * and how a composition lets go of it.
 *
 * Shared by the two compositions in this package: `compose-strand.ts` (a strand's `Database`) and
 * `compose-extension.ts` (an extension's, over a control node). Held apart from both so the shim
 * over the published plugin signature, and the release order its comments argue for, exist once.
 */

import type { Database, VTablePluginInfo, FunctionPluginInfo, CollationPluginInfo, TypePluginInfo } from '@quereus/quereus';
import type { SqlCommitDurabilityListener, CommitFullyHeldListener, OfflineMode, SqlBlobService } from '@optimystic/quereus-plugin-optimystic/plugin';
import type { Libp2p } from '@libp2p/interface';
import type { ICohortReachability, IRepo } from '@optimystic/db-core';
import type { CollectionRegistrySource } from './empty-collections.js';

/**
 * Minimal interface for the CollectionFactory returned by the optimystic plugin.
 * We only need the methods these compositions actually use.
 */
export interface CollectionFactory {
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
 * Result of registering the optimystic plugin. The published plugin signature
 * does not surface `collectionFactory` / `hydrate`, so this is the local shim
 * over what `@optimystic/quereus-plugin-optimystic/plugin` actually returns
 * (see its `plugin.ts` — `hydrate` delegates to `optimysticModule.hydrateCatalog`).
 */
export interface OptimysticPluginResult {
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
	 * `createEmptyCollections`).
	 */
	txnBridge: { dispose(): void } & CollectionRegistrySource;
	/** The offline queue, constructed on every registration; idle until something is queued. */
	offline: OfflineMode;
	/**
	 * The blob service of the plugin's default network — for a strand connection, that strand's,
	 * since it has exactly one. Constructed on every registration, and nothing about it is optional:
	 * the backend behind it is resolved by the `hydrate` below, which every connect runs, whether or
	 * not the app ever puts or reads a blob.
	 */
	blobs: SqlBlobService;
	[key: string]: unknown;
}

/** Registration shape shared by the crypto and optimystic plugin results. */
export interface PluginRegistrations {
	vtables?: VTablePluginInfo[];
	functions?: FunctionPluginInfo[];
	collations?: CollationPluginInfo[];
	/** Column types, such as the optimystic plugin's `blobref`. A table declaring one refuses to open where it is unregistered. */
	types?: TypePluginInfo[];
}

/**
 * Inline equivalent of `@quereus/quereus`'s `registerPlugin`, registering the same four
 * kinds (vtables, functions, collations, types). Used directly for the optimystic
 * result (so a composition can read `collectionFactory` off the same object),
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

/**
 * Release a composition's hold on the optimystic plugin. The offline queue goes first: its drain
 * keeps timers and may have a submission in flight, which reports its commit through the bridge's
 * follower, so the bridge must outlive it (the plugin's own `dispose()` orders them the same way).
 * A queue `hydrate` restored before a failed composition is stopped here too. Then the transaction
 * bridge: its durability follower subscribes to the node's `StorageRepo`, and cadre-core keeps a
 * strand's node across a database rebuild, so a bridge never disposed stays subscribed once per
 * rebuild. Then the collection factory: a node the composition created is stopped with it; an
 * injected node is left running, because it belongs to the caller — cadre-core keeps a strand's
 * node up across a failed database build and retries the build on it, and an extension's node is
 * the party's control node, which outlives every extension on it.
 *
 * Disposes the queue and bridge itself rather than calling the plugin's `dispose()`, which would
 * release the factory a second time on the created-node path (`shutdown()` ends with the same
 * `dispose()`).
 */
export async function releaseOptimysticPlugin(plugin: OptimysticPluginResult, createdNode: Libp2p | null): Promise<void> {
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
