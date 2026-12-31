/**
 * The supervisor over the extension packages an operator loaded into this node: it decides when a
 * loaded package may act for the party, builds the one context the package reaches everything
 * through (`node-extension.ts`), and keeps one package's failure to itself
 * (docs/cadre/extensions.md → "Packages an operator loads on a machine").
 *
 * ## Loading is the operator's choice; acting for the party is the party's
 *
 * The host activates a loaded package only while the party's control database holds a live
 * `CadreControl.Extension` row for that package's extension id. With no row the package is
 * **idle**: never started, no database, no protocols, and it says so in the node's status. That is
 * the one invariant the whole design rests on, and it is why the host never installs a row itself —
 * not even on a node that holds an owner key. An operator's decision to run a package is not the
 * party's consent to its tables.
 *
 * The party's row is read by `ExtensionManager.open`, which refuses with
 * {@link ExtensionNotInstalledError} when there is none, so there is no second place that decides
 * whether the party consents.
 *
 * ## Two kinds of failure, and only one of them is this module's
 *
 * A package that cannot be LOADED is a configuration error and fails `cadre start` — the loader's
 * job (`@serfab/cadre-cli`). The host still asserts the host-interface version and refuses two
 * modules claiming one extension id in its constructor, so an embedder that passes modules
 * directly gets the same refusal rather than a node that silently runs one of them.
 *
 * A package that is loaded and then MISBEHAVES is isolated here. A throw from `start`, from `stop`
 * or from an activity listener disables that one package, is logged, and shows in the status. It
 * never stops the node, never fails `CadreNode.start()`, and never delays the control start: the
 * first activation pass is armed after `start()` resolves, so an extension cannot enter the
 * budgeted storage work of a control start, and a node configured with no packages does nothing
 * new at all.
 *
 * A `failed` package is not retried by the backstop — a package that threw on start will throw
 * again, and a retry loop would fill the log. It is retried on the next node start, so a restart
 * is the operator's remedy.
 *
 * ## The activation pass
 *
 * One idempotent pass, run on three triggers: the party's `Extension` watch firing, a control
 * sibling becoming reachable (a cold `openExtension` refuses while this machine can reach none of
 * the party's others, and that refusal is retryable), and a backstop timer that is armed only
 * while some package is still idle. Per package: a live row and not active → open, build the
 * context, `start`, mark active; a live row and already active → nothing; not installed → idle with
 * that reason.
 *
 * Deactivation goes the other way, and the order matters: unregister the package's protocols, so
 * no new inbound stream reaches it; abort the context's signal; `await stop()` under
 * {@link EXTENSION_STOP_TIMEOUT_MS}; then put the handle down. A tombstoned row reaches the host
 * through `ExtensionManager.registerRelease`, which is awaited BEFORE the handle's `Database` is
 * closed — a `stop()` that cannot write is a silent data-loss path for a package that flushes on
 * stop.
 *
 * An inbound handler still running when a package is deactivated is cut off when the node's libp2p
 * stops, as every other protocol's is: `unhandle` does not abort a stream already dispatched, and
 * pretending otherwise would need a stream registry this does not earn.
 */

import debug from 'debug';
import type { Connection, Libp2p } from '@libp2p/interface';
import type { Database } from '@quereus/quereus';
import type { IKVStore } from '@optimystic/db-p2p';
import { assertExtensionId } from '@serfab/quereus-plugin-sereus';
import { type ControlStream, withTimeout } from './control-stream.js';
import { describeThrown } from './describe-thrown.js';
import { ExtensionNotInstalledError, type ExtensionDefinition, type ExtensionHandle } from './extension-manager.js';
import {
	NODE_EXTENSION_API_VERSION,
	type NodeExtensionContext,
	type NodeExtensionEntry,
	type NodeExtensionExtensions,
	type NodeExtensionLocalStore,
	type NodeExtensionRequestHandler,
	type NodeExtensionStatus,
	type NodeExtensionStrand,
	type NodeExtensionStrandActivity,
	type NodeExtensionStrands,
} from './node-extension.js';
import type { SAppConfig } from './types.js';
import { answerExtensionRequest, extensionProtocolId } from './node-extension-protocol.js';
import { defaultTimeoutScheduler, type TimeoutScheduler } from './timeout-scheduler.js';

const log = debug('sereus:cadre:node-extension-host');

/**
 * How long the host waits between activation passes while any package is still idle — the path a
 * party's row arriving without this machine's storage announcing it takes, and the backstop behind
 * the sibling-reachable retry. One small control read per idle package per period, and no timer at
 * all once every package is active or failed.
 */
export const EXTENSION_ACTIVATION_RETRY_MS = 60_000;

/** How long one package's `stop()` may take before it is logged and abandoned. */
// eslint-disable-next-line no-restricted-syntax -- link-independent: bounds a third-party package's own teardown, which touches the network only through writes its queue already holds
export const EXTENSION_STOP_TIMEOUT_MS = 5_000;

/**
 * The prefix every node-local key an extension package writes sits under, inside the control
 * scope's own key-value store.
 *
 * NOTE: the one other writer of that store is Optimystic's offline journal, whose records are
 * keyed under `optimystic-offline/<journalLabel>/` (`offline-config.ts` in
 * `@optimystic/quereus-plugin-optimystic`), so no journal label — `ext-<id>` included — can produce
 * a key under this prefix. That is the only thing keeping a package out of the journal, so a change
 * to this constant means re-checking that argument.
 *
 * This is also the one key-value namespace in that store NOT declared in Optimystic's
 * `NODE_KV_NAMESPACES`, which is the list a file-backed store's block listing skips when it shares a
 * base path with block storage — and the control scope's does. A listing therefore walks this
 * prefix, which costs one directory read per package and yields nothing, because
 * {@link assertLocalKey} refuses the one key that would make it yield: a block id is a directory
 * holding `meta.json`. Declaring the prefix upstream would be the structural fix; until then that
 * refusal is what keeps a package from fabricating a block id.
 */
export const NODE_EXTENSION_LOCAL_KEY_PREFIX = 'sereus-ext/';

/**
 * The one key-name a node-local key may not end in. A file-backed store writes the key `a/b` as the
 * file `a/b.json`, and Optimystic's block listing yields every directory holding a `meta.json` as a
 * block id (`FileBatchBackend.listBlockIds`) — so a package writing the key `meta` would make this
 * node report `sereus-ext/<extensionId>` as a block it holds. See the NOTE on
 * {@link NODE_EXTENSION_LOCAL_KEY_PREFIX}.
 */
const RESERVED_LOCAL_KEY_SEGMENT = 'meta';

/** What one node-local key may be made of: one or more `/`-separated segments within this charset. */
const LOCAL_KEY_SEGMENT = /^[A-Za-z0-9._~@+-]+$/;

/** Cap on one node-local key, so a key stays inside the path length a filesystem-backed store needs. */
const MAX_LOCAL_KEY_LENGTH = 200;

/**
 * The two calls the host makes on the node's extensions seam, declared on their own so the host
 * can be driven without a control network. `ExtensionManager` satisfies it.
 */
export interface NodeExtensionManagerHandle {
	/** Open the extension, which refuses with {@link ExtensionNotInstalledError} while the party has no live row. */
	open(def: ExtensionDefinition): Promise<ExtensionHandle>;
	/** {@link open} at `def`'s version or a newer one, for a granted package (`ExtensionManager.openAtLeast`). */
	openAtLeast(def: ExtensionDefinition): Promise<ExtensionHandle>;
	/** Register what is awaited before this id's handle is closed; returns a disposer. */
	registerRelease(id: string, release: () => Promise<void>): () => void;
}

/** What {@link NodeExtensionHost} reads off its `CadreNode`. Everything that can change per call is a function. */
export interface NodeExtensionHostDeps {
	readonly partyId: string;
	/** The packages the operator configured, in configuration order. */
	readonly modules: readonly NodeExtensionEntry[];
	/** The node's extensions seam, or null before `start()` and after `cleanup()`. */
	readonly extensions: () => NodeExtensionManagerHandle | null;
	/** The control libp2p node, which serves every package's protocols; null outside a run. */
	readonly controlNode: () => Pick<Libp2p, 'handle' | 'unhandle'> | null;
	/** This machine's control peer id, or undefined outside a run. */
	readonly peerId: () => string | undefined;
	/** The control scope's key-value store, behind each package's node-local slot. */
	readonly nodeLocalStore: () => Promise<IKVStore | undefined>;
	/** Subscribe to arrivals on strands this machine stores; returns an unsubscribe. */
	readonly subscribeStrandActivity: (listener: (activity: NodeExtensionStrandActivity) => void) => () => void;
	/** The party's machines this one reaches now ({@link NodeExtensionContext.siblings}). */
	readonly siblings: () => readonly string[];
	/** Call `protocolId` on `peerId` over an open connection; `timeoutMs` undefined takes the node's default. */
	readonly callSibling: (peerId: string, protocolId: string, request: Uint8Array, timeoutMs: number | undefined) => Promise<Uint8Array>;
	/** The node's strands, behind a granted package's {@link NodeExtensionContext.strands}. */
	readonly strands: NodeExtensionStrandDeps;
	/** A live `Extension` row appeared for an id this node had none for (`extension:installed`). */
	readonly onInstalled: (id: string) => void;
	readonly scheduler?: TimeoutScheduler;
	/** Defaults to {@link EXTENSION_ACTIVATION_RETRY_MS}. */
	readonly retryMs?: number;
	/** Defaults to {@link EXTENSION_STOP_TIMEOUT_MS}. */
	readonly stopTimeoutMs?: number;
}

/**
 * What `CadreNode` does for a package's strand access, for every app: the host narrows it to the
 * apps the package's grant names before a package sees it.
 */
export interface NodeExtensionStrandDeps {
	/** Every strand this node runs whose app it knows, with the schema attached here if any. */
	list(): readonly NodeExtensionStrand[];
	/** Claim the strand with `sApp` for the package `extensionId`. */
	claim(strandId: string, sApp: SAppConfig, extensionId: string): Promise<void>;
	/** The claimed strand's database, woken and writable. */
	database(strandId: string, timeoutMs: number | undefined): Promise<Database>;
}

/** One package's live run: what has to be put down again to deactivate it. */
interface ActivePackage {
	readonly handle: ExtensionHandle;
	readonly abort: AbortController;
	/** Protocol ids registered on the control node, in registration order. */
	readonly protocols: string[];
	readonly activityListeners: Set<(activity: NodeExtensionStrandActivity) => void>;
	readonly siblingListeners: Set<(siblings: readonly string[]) => void>;
	unregisterRelease: () => void;
}

/** One configured package and what the host knows about it. */
interface Supervised {
	readonly entry: NodeExtensionEntry;
	readonly extensionId: string;
	state: NodeExtensionStatus['state'];
	detail?: string;
	/**
	 * Whether the party was last seen WITHOUT a live row for this id. The install edge
	 * (`extension:installed`) is this going false, so a row that was already there when the node
	 * started is not reported as an install.
	 */
	noLiveRow: boolean;
	active: ActivePackage | null;
}

/** One `CadreNode`'s extension packages: when each one runs, and what it runs against. */
export class NodeExtensionHost {
	private readonly packages: readonly Supervised[];
	private readonly scheduler: TimeoutScheduler;
	private readonly retryMs: number;
	private readonly stopTimeoutMs: number;
	/** True until {@link arm}: nothing activates on a node that has not started. */
	private stopped = true;
	/** The sibling set last reported to packages, sorted and joined, so a repeat is not reported. */
	private lastSiblings = '';
	private passInFlight: Promise<void> | null = null;
	/** An edge that arrived while a pass was running; the pass runs again rather than missing it. */
	private passQueued = false;
	/** The coalescing timer behind {@link schedulePass}, so a burst of edges costs one pass. */
	private scheduled: unknown;
	private backstop: unknown;
	/** One subscription to the node's activity feed, shared by every package that asked for one. */
	private activityUnsubscribe: (() => void) | undefined;

	/**
	 * @throws when a module declares a host-interface version this release does not serve, when its
	 *   extension id is not a valid one, or when two modules claim the same extension id — all three
	 *   are configuration errors, and a node must not start having silently picked one of them.
	 */
	constructor(private readonly deps: NodeExtensionHostDeps) {
		this.scheduler = deps.scheduler ?? defaultTimeoutScheduler;
		this.retryMs = deps.retryMs ?? EXTENSION_ACTIVATION_RETRY_MS;
		this.stopTimeoutMs = deps.stopTimeoutMs ?? EXTENSION_STOP_TIMEOUT_MS;
		const byId = new Map<string, NodeExtensionEntry>();
		this.packages = deps.modules.map((entry) => {
			const { hostApiVersion, definition } = entry.exports;
			if (hostApiVersion !== NODE_EXTENSION_API_VERSION) {
				throw new Error(
					`Extension package ${JSON.stringify(entry.module)} declares host interface version `
					+ `${String(hostApiVersion)}; this release serves version ${NODE_EXTENSION_API_VERSION}. `
					+ 'The package was built for another release of @serfab/cadre-core.'
				);
			}
			assertExtensionId(definition.id);
			const clash = byId.get(definition.id);
			if (clash) {
				throw new Error(
					`Extension packages ${JSON.stringify(clash.module)} and ${JSON.stringify(entry.module)} both `
					+ `claim the extension id ${JSON.stringify(definition.id)}. One party cannot run two packages `
					+ 'over one extension; remove one of them.'
				);
			}
			byId.set(definition.id, entry);
			return {
				entry,
				extensionId: definition.id,
				state: 'idle' as const,
				detail: 'this node has not started yet',
				noLiveRow: false,
				active: null,
			};
		});
	}

	/** What every configured package is doing, in configuration order. Empty when none is configured. */
	status(): readonly NodeExtensionStatus[] {
		return this.packages.map((supervised) => ({
			module: supervised.entry.module,
			extensionId: supervised.extensionId,
			state: supervised.state,
			...(supervised.detail !== undefined && { detail: supervised.detail }),
		}));
	}

	/**
	 * Begin activating. Called once `CadreNode.start()` has resolved, so the first pass runs outside
	 * the control start; a package that failed in a previous run of this host is retried from here,
	 * which is why a restart is the remedy for one that threw.
	 */
	arm(): void {
		this.stopped = false;
		for (const supervised of this.packages) {
			if (supervised.state === 'failed') {
				this.markIdle(supervised, 'retrying after the node restart');
			}
		}
		this.schedulePass('the node started');
	}

	/**
	 * Something changed that an idle package may be waiting for — the party's `Extension` rows, or a
	 * control sibling becoming reachable. Coalesced: a burst of edges costs one pass.
	 */
	notifyChanged(reason: string): void {
		this.schedulePass(reason);
	}

	/**
	 * Stop every package and hold no timer. Called from `CadreNode.cleanup` BEFORE the extension
	 * handles are closed, so each package's `stop()` still has its database; a later `arm()` starts
	 * them again.
	 */
	async stop(): Promise<void> {
		this.stopped = true;
		this.clearTimer('scheduled');
		this.clearTimer('backstop');
		this.activityUnsubscribe?.();
		this.activityUnsubscribe = undefined;
		// A pass may be inside a package's `start()`; let it finish rather than deactivating around it.
		await this.passInFlight?.catch(() => undefined);
		for (const supervised of this.packages) {
			const failure = await this.deactivate(supervised, 'the node is stopping');
			this.settleAfterDeactivation(supervised, failure, 'the node is stopping');
		}
		// The next run's packages start with nobody reachable, so the machines this run last
		// reported are news to them when they reconnect.
		this.lastSiblings = '';
	}

	/**
	 * Run one activation pass now. Public so a spec can drive the host without timers; concurrent
	 * callers join the pass in flight, which then runs again for whatever arrived during it.
	 */
	async runActivationPass(reason: string): Promise<void> {
		if (this.passInFlight) {
			this.passQueued = true;
			await this.passInFlight.catch(() => undefined);
			return;
		}
		this.passInFlight = this.passLoop(reason);
		try {
			await this.passInFlight;
		} finally {
			this.passInFlight = null;
		}
	}

	/** One pass, then another for every edge that arrived during it, then re-arm the backstop. */
	private async passLoop(reason: string): Promise<void> {
		let why = reason;
		do {
			this.passQueued = false;
			log('activation pass (%s)', why);
			for (const supervised of this.packages) {
				if (this.stopped) {
					return;
				}
				await this.settle(supervised);
			}
			why = 'an edge arrived during the last pass';
		} while (this.passQueued && !this.stopped);
		this.armBackstop();
	}

	/** This package's verdict for one pass. */
	private async settle(supervised: Supervised): Promise<void> {
		// `active` needs nothing: a withdrawn row reaches the host through the release hook, not here.
		// `failed` is deliberately not retried until the node restarts.
		if (supervised.state !== 'idle') {
			return;
		}
		const manager = this.deps.extensions();
		if (!manager) {
			this.markIdle(supervised, 'this node is not running');
			return;
		}
		let handle: ExtensionHandle;
		try {
			handle = await manager.open(supervised.entry.exports.definition);
		} catch (error) {
			if (error instanceof ExtensionNotInstalledError) {
				supervised.noLiveRow = true;
				this.markIdle(supervised, 'the party has not installed this extension: an owner installs it from their app');
				return;
			}
			// A refused cold apply while this machine is alone, a party whose extensions could not be
			// read, a node with no storage: each names itself, and each is retried by the next pass.
			this.markIdle(supervised, describeThrown(error));
			return;
		}
		if (supervised.noLiveRow) {
			supervised.noLiveRow = false;
			this.report(() => this.deps.onInstalled(supervised.extensionId), `reporting the install of ${supervised.extensionId}`);
		}
		await this.activate(supervised, manager, handle);
	}

	/** Build the context and start the package against it. */
	private async activate(supervised: Supervised, manager: NodeExtensionManagerHandle, handle: ExtensionHandle): Promise<void> {
		let store: IKVStore | undefined;
		try {
			store = await this.deps.nodeLocalStore();
		} catch (error) {
			this.markIdle(supervised, `this node's local store could not be opened: ${describeThrown(error)}`);
			return;
		}
		if (!store) {
			// Unreachable through `open`, which refuses an extension on a node with no storage; here so
			// a future storage seam cannot activate a package whose `local` slot would throw per call.
			this.markIdle(supervised, 'this node has no storage configured, so a package has nowhere to keep its node-local keys');
			return;
		}
		const peerId = this.deps.peerId();
		if (!peerId) {
			this.markIdle(supervised, 'this node has no control peer id yet');
			return;
		}
		const active: ActivePackage = {
			handle,
			abort: new AbortController(),
			protocols: [],
			activityListeners: new Set(),
			siblingListeners: new Set(),
			unregisterRelease: () => undefined,
		};
		supervised.active = active;
		// Registered BEFORE `start` runs: a row tombstoned while a slow `start` is still going must
		// still stop the package before the handle's database is closed under it.
		active.unregisterRelease = manager.registerRelease(supervised.extensionId, async () => {
			const failure = await this.deactivate(supervised, 'the party withdrew its Extension row');
			supervised.noLiveRow = true;
			this.settleAfterDeactivation(supervised, failure, 'the party withdrew its Extension row');
		});
		try {
			await supervised.entry.exports.start(this.buildContext(supervised, active, store, peerId));
		} catch (error) {
			await this.fail(supervised, `start() threw: ${describeThrown(error)}`);
			return;
		}
		// NOTE: a deactivation that ran while `start` was still going already put this run down, and
		// its verdict stands — marking it active here would report a package nothing is running.
		if (supervised.active !== active) {
			return;
		}
		supervised.state = 'active';
		delete supervised.detail;
		log('%s is active for party %s', supervised.extensionId, this.deps.partyId);
	}

	/** The one object a package reaches everything through. Fresh per activation. */
	private buildContext(supervised: Supervised, active: ActivePackage, store: IKVStore, peerId: string): NodeExtensionContext {
		const id = supervised.extensionId;
		return {
			extensionId: id,
			partyId: this.deps.partyId,
			peerId,
			options: supervised.entry.options,
			database: active.handle.database,
			offline: active.handle.offline,
			ownerKeys: () => active.handle.ownerKeys(),
			local: namespacedLocalStore(store, id),
			onStrandActivity: (listener) => this.addActivityListener(active, listener),
			strands: this.strandsFor(supervised, active),
			extensions: this.extensionsFor(supervised, active),
			registerProtocol: (name, handler) => this.registerProtocol(supervised, active, name, handler),
			siblings: () => this.deps.siblings(),
			onSiblingsChanged: (listener) => {
				active.siblingListeners.add(listener);
				return () => active.siblingListeners.delete(listener);
			},
			call: (peerId, name, request, options) => this.callSibling(supervised, active, peerId, name, request, options?.timeoutMs),
			log: (message, ...args) => log(`[${id}] ${message}`, ...args),
			warn: (message, ...args) => console.warn(`[sereus] extension ${id}: ${message}`, ...args),
			signal: active.abort.signal,
		};
	}

	/**
	 * {@link NodeExtensionContext.strands}, narrowed to the apps the operator granted; undefined
	 * without a grant. Every call is refused once the package is being stopped.
	 */
	private strandsFor(supervised: Supervised, active: ActivePackage): NodeExtensionStrands | undefined {
		const grant = supervised.entry.strandAccess;
		if (grant === undefined) {
			return undefined;
		}
		const id = supervised.extensionId;
		const granted = (strand: NodeExtensionStrand): boolean => grant === true || grant.includes(strand.sAppId);
		const reachable = (strandId: string): NodeExtensionStrand => {
			if (active.abort.signal.aborted) {
				throw new Error(`Extension ${JSON.stringify(id)} cannot reach strand ${strandId}: this package is being stopped`);
			}
			const strand = this.deps.strands.list().find((candidate) => candidate.strandId === strandId);
			if (!strand || !granted(strand)) {
				throw new Error(`Extension ${JSON.stringify(id)} cannot reach strand ${strandId}: this node runs no strand of an app it was granted by that id`);
			}
			return strand;
		};
		return {
			list: () => this.deps.strands.list().filter(granted),
			claim: async (strandId, sApp) => {
				const strand = reachable(strandId);
				if (sApp.id !== strand.sAppId) {
					throw new Error(`Extension ${JSON.stringify(id)} cannot claim strand ${strandId} with app ${sApp.id}: the strand is app ${strand.sAppId}'s`);
				}
				await this.deps.strands.claim(strandId, sApp, id);
			},
			database: async (strandId, options) => {
				reachable(strandId);
				return await this.deps.strands.database(strandId, options?.timeoutMs);
			},
		};
	}

	/**
	 * {@link NodeExtensionContext.extensions}, narrowed to the extension ids the operator granted;
	 * undefined without a grant. Every call is refused once the package is being stopped.
	 */
	private extensionsFor(supervised: Supervised, active: ActivePackage): NodeExtensionExtensions | undefined {
		const grant = supervised.entry.extensionAccess;
		if (grant === undefined) {
			return undefined;
		}
		const id = supervised.extensionId;
		return {
			open: async (definition) => {
				if (active.abort.signal.aborted) {
					throw new Error(`Extension ${JSON.stringify(id)} cannot open extension ${JSON.stringify(definition.id)}: this package is being stopped`);
				}
				if (grant !== true && !grant.includes(definition.id)) {
					throw new Error(`Extension ${JSON.stringify(id)} cannot open extension ${JSON.stringify(definition.id)}: it was not granted that extension`);
				}
				const manager = this.deps.extensions();
				if (!manager) {
					throw new Error(`Extension ${JSON.stringify(id)} cannot open extension ${JSON.stringify(definition.id)}: this node is not running`);
				}
				return (await manager.openAtLeast(definition)).database;
			},
		};
	}

	/** {@link NodeExtensionContext.registerProtocol}: one request/response protocol under this extension's own prefix. */
	private async registerProtocol(
		supervised: Supervised,
		active: ActivePackage,
		name: string,
		handler: NodeExtensionRequestHandler
	): Promise<void> {
		const protocolId = extensionProtocolId(supervised.extensionId, name);
		if (active.abort.signal.aborted) {
			throw new Error(`Cannot serve ${protocolId}: this package is being stopped`);
		}
		const node = this.deps.controlNode();
		if (!node) {
			throw new Error(`Cannot serve ${protocolId}: this node is not running`);
		}
		// `runOnLimitedConnection`, as wake and strand-addr do: a NAT'd sibling is reached over a
		// circuit-relay connection, which libp2p marks limited, and that is the connection the
		// party's own machines mostly have.
		await node.handle(protocolId, async (rawStream: unknown, rawConnection: unknown) => {
			const remotePeerId = (rawConnection as Connection).remotePeer.toString();
			await answerExtensionRequest(rawStream as ControlStream, protocolId, remotePeerId, handler);
		}, { runOnLimitedConnection: true });
		// A deactivation that began while this registration was in flight has already swept
		// `active.protocols`, so pushing onto it now would leave the handler registered for the life
		// of the node — serving the party's members a package nothing is running. `deactivate` clears
		// `supervised.active` before it awaits anything, so this check cannot miss one. It does not
		// throw: the deactivation's own verdict stands (see the NOTE in {@link activate}), and the
		// package has an aborted signal telling it to wind up.
		if (supervised.active !== active) {
			log('%s: %s was registered as the package stopped; unregistering it', supervised.extensionId, protocolId);
			await this.unregisterProtocols(supervised.extensionId, [protocolId]);
			return;
		}
		active.protocols.push(protocolId);
		log('%s serves %s', supervised.extensionId, protocolId);
	}

	/** {@link NodeExtensionContext.onStrandActivity}: one listener on the node's arrival feed. */
	private addActivityListener(
		active: ActivePackage,
		listener: (activity: NodeExtensionStrandActivity) => void
	): () => void {
		active.activityListeners.add(listener);
		// Subscribed on first need, so a node whose packages never ask holds no subscription.
		if (!this.activityUnsubscribe && !this.stopped) {
			this.activityUnsubscribe = this.deps.subscribeStrandActivity((activity) => this.dispatchActivity(activity));
		}
		return () => active.activityListeners.delete(listener);
	}

	/**
	 * One arrival, to every active package that asked for it.
	 *
	 * A listener that throws disables its package: this runs on a timer with no remote trigger, so a
	 * throw here is the package's own bug rather than something a peer did — unlike a request
	 * handler's throw, which is one member's malformed request and leaves the package serving.
	 */
	private dispatchActivity(activity: NodeExtensionStrandActivity): void {
		this.dispatch('onStrandActivity', (active) => active.activityListeners, activity);
	}

	/**
	 * The node's reachable machines may have changed: tell every active package that asked, when
	 * the set really did change. Called by the node on every connection, identify and membership
	 * edge, most of which leave the set as it was.
	 */
	notifySiblingsChanged(): void {
		const siblings = [...this.deps.siblings()].sort();
		const key = siblings.join(',');
		if (key === this.lastSiblings) {
			return;
		}
		this.lastSiblings = key;
		this.dispatch('onSiblingsChanged', (active) => active.siblingListeners, siblings);
	}

	/** One event to every listener of every active package; a listener that throws disables its package. */
	private dispatch<T>(what: string, listeners: (active: ActivePackage) => Set<(event: T) => void>, event: T): void {
		for (const supervised of this.packages) {
			const active = supervised.active;
			if (!active) {
				continue;
			}
			for (const listener of [...listeners(active)]) {
				try {
					listener(event);
				} catch (error) {
					const detail = `an ${what} listener threw: ${describeThrown(error)}`;
					log('%s: %s', supervised.extensionId, detail);
					void this.fail(supervised, detail).catch((failure: unknown) =>
						log('%s: disabling it after the listener threw failed: %s', supervised.extensionId, describeThrown(failure)));
					break;
				}
			}
		}
	}

	/** {@link NodeExtensionContext.call}: this extension's own protocol on one of the party's reachable machines. */
	private async callSibling(
		supervised: Supervised,
		active: ActivePackage,
		peerId: string,
		name: string,
		request: Uint8Array,
		timeoutMs: number | undefined,
	): Promise<Uint8Array> {
		const protocolId = extensionProtocolId(supervised.extensionId, name);
		if (active.abort.signal.aborted) {
			throw new Error(`Cannot call ${protocolId}: this package is being stopped`);
		}
		// Only the party's own machines: a package must not be able to reach a peer the node is
		// connected to for another reason, such as a relay.
		if (!this.deps.siblings().includes(peerId)) {
			throw new Error(`Cannot call ${protocolId} on ${peerId}: it is not one of the party's machines this one reaches`);
		}
		return await this.deps.callSibling(peerId, protocolId, request, timeoutMs);
	}

	/** Put one package's run down, in the order the module doc sets out. Returns how its `stop()` failed, if it did. */
	private async deactivate(supervised: Supervised, why: string): Promise<string | undefined> {
		const active = supervised.active;
		if (!active) {
			return undefined;
		}
		supervised.active = null;
		log('deactivating %s (%s)', supervised.extensionId, why);
		await this.unregisterProtocols(supervised.extensionId, active.protocols);
		active.activityListeners.clear();
		active.siblingListeners.clear();
		active.abort.abort(new Error(`extension package ${supervised.extensionId} is stopping: ${why}`));
		const failure = await this.callStop(supervised);
		active.unregisterRelease();
		return failure;
	}

	/** Mark a deactivated package `failed` when its own `stop()` failed, else idle with why it stopped. */
	private settleAfterDeactivation(supervised: Supervised, stopFailure: string | undefined, why: string): void {
		if (stopFailure !== undefined) {
			supervised.state = 'failed';
			supervised.detail = stopFailure;
			return;
		}
		if (supervised.state !== 'failed') {
			this.markIdle(supervised, why);
		}
	}

	/** No new inbound stream reaches the package: its protocols go before anything else. `protocols` is emptied. */
	private async unregisterProtocols(extensionId: string, protocols: string[]): Promise<void> {
		const node = this.deps.controlNode();
		for (const protocolId of protocols.splice(0)) {
			if (!node) {
				continue;
			}
			try {
				await node.unhandle(protocolId);
			} catch (error) {
				// A node already stopping has dropped its handlers with its registrar.
				log('%s: unregistering %s failed: %s', extensionId, protocolId, describeThrown(error));
			}
		}
	}

	/** The package's own `stop()`, bounded. Returns the failure text when it threw or expired. */
	private async callStop(supervised: Supervised): Promise<string | undefined> {
		const module = supervised.entry.exports;
		if (!module.stop) {
			return undefined;
		}
		try {
			// The deadline does not cancel the call — the context's signal is already aborted, which is
			// how a package is told to wind up — so an expired `stop()` is abandoned, not interrupted.
			await withTimeout(this.stopTimeoutMs, `extension package ${supervised.extensionId} stop()`,
				async () => { await module.stop?.(); });
			return undefined;
		} catch (error) {
			const detail = `stop() failed: ${describeThrown(error)}`;
			log('%s: %s', supervised.extensionId, detail);
			return detail;
		}
	}

	/** Disable one package and leave every other alone. */
	private async fail(supervised: Supervised, detail: string): Promise<void> {
		await this.deactivate(supervised, detail);
		supervised.state = 'failed';
		supervised.detail = detail;
		console.warn(
			`[sereus] extension package ${supervised.entry.module} (${supervised.extensionId}) is disabled: ${detail}. `
			+ 'Every other package and the node itself go on running; restart the node to try it again.'
		);
	}

	private markIdle(supervised: Supervised, detail: string): void {
		supervised.state = 'idle';
		supervised.detail = detail;
	}

	/** Call back into the node without letting its throw reach a pass. */
	private report(call: () => void, what: string): void {
		try {
			call();
		} catch (error) {
			log('%s failed: %s', what, describeThrown(error));
		}
	}

	/** Coalesce edges onto one pass, and run it off this turn so no caller's await covers a package's `start`. */
	private schedulePass(reason: string): void {
		if (this.stopped || this.scheduled !== undefined) {
			return;
		}
		this.scheduled = this.scheduler.setTimeout(() => {
			this.scheduled = undefined;
			void this.runActivationPass(reason).catch((error: unknown) =>
				log('activation pass (%s) failed: %s', reason, describeThrown(error)));
		}, 0);
	}

	/** Hold the retry timer only while some package is still waiting for something. */
	private armBackstop(): void {
		const waiting = !this.stopped && this.packages.some((supervised) => supervised.state === 'idle');
		if (!waiting) {
			this.clearTimer('backstop');
			return;
		}
		if (this.backstop !== undefined) {
			return;
		}
		this.backstop = this.scheduler.setTimeout(() => {
			this.backstop = undefined;
			void this.runActivationPass('the activation backstop').catch((error: unknown) =>
				log('the backstop activation pass failed: %s', describeThrown(error)));
		}, this.retryMs);
	}

	private clearTimer(which: 'scheduled' | 'backstop'): void {
		const handle = this[which];
		if (handle !== undefined) {
			this.scheduler.clearTimeout(handle);
			this[which] = undefined;
		}
	}
}

/**
 * One package's slice of the node's local key-value store: every key under
 * `sereus-ext/<extensionId>/`, with the namespace stripped off whatever `list` returns. Two
 * packages cannot see each other's keys, because the namespace carries the extension id and `list`
 * prefixes the caller's own argument — so a package listing `''` gets its own keys and nothing
 * else.
 *
 * NOTE: a filesystem-backed store makes each key a file, so on Windows and macOS two keys that
 * differ only in case are ONE record. A package keying by something case-sensitive (a peer id) is
 * fine in practice but not in principle; key by lowercase hex where that matters.
 */
function namespacedLocalStore(store: IKVStore, extensionId: string): NodeExtensionLocalStore {
	const namespace = `${NODE_EXTENSION_LOCAL_KEY_PREFIX}${extensionId}/`;
	return {
		get: async (key) => await store.get(namespace + assertLocalKey(extensionId, key)),
		set: async (key, value) => await store.set(namespace + assertLocalKey(extensionId, key), value),
		delete: async (key) => await store.delete(namespace + assertLocalKey(extensionId, key)),
		list: async (prefix) => {
			const keys = await store.list(namespace + assertLocalPrefix(extensionId, prefix));
			return keys.map((key) => key.slice(namespace.length));
		},
	};
}

/**
 * The key, if it is one this store may hold: {@link assertLocalPathShape}, and not one whose last
 * segment would make a file a block listing reads as metadata
 * ({@link RESERVED_LOCAL_KEY_SEGMENT}). A prefix is not held as a record and so is not refused for
 * that, which is why the two checks are apart.
 */
function assertLocalKey(extensionId: string, key: string): string {
	assertLocalPathShape(extensionId, key, 'key');
	const segments = key.split('/');
	if (segments[segments.length - 1] === RESERVED_LOCAL_KEY_SEGMENT) {
		throw new Error(
			`Extension ${JSON.stringify(extensionId)} cannot use the node-local key ${JSON.stringify(key)}: no key may `
			+ `end in the segment ${JSON.stringify(RESERVED_LOCAL_KEY_SEGMENT)}, because a key becomes a file name and `
			+ "that one is read as a stored block's metadata file."
		);
	}
	return key;
}

/**
 * The shape both a key and a listing prefix must have. Each becomes a file path in a
 * filesystem-backed store, so a `..` segment would reach outside the party's own storage directory,
 * and an empty segment or a backslash would name something the store cannot read back.
 */
function assertLocalPathShape(extensionId: string, path: string, what: 'key' | 'prefix'): void {
	const segments = path.split('/');
	const valid = path.length > 0 && path.length <= MAX_LOCAL_KEY_LENGTH
		&& segments.every((segment) => LOCAL_KEY_SEGMENT.test(segment) && segment !== '.' && segment !== '..');
	if (!valid) {
		throw new Error(
			`Extension ${JSON.stringify(extensionId)} cannot use the node-local ${what} ${JSON.stringify(path)}: it is `
			+ `1-${MAX_LOCAL_KEY_LENGTH} characters of one or more '/'-separated segments within `
			+ "[A-Za-z0-9._~@+-], and no segment may be '.' or '..' (it becomes a file name)."
		);
	}
}

/**
 * The prefix, if it is one this store may list by. Empty lists the package's own keys; anything
 * else names a group and must end in `/`, because a filesystem-backed store reads a prefix as a
 * directory and would answer a half-segment prefix with nothing (`FileKVStore.list`).
 */
function assertLocalPrefix(extensionId: string, prefix: string): string {
	if (prefix === '') {
		return prefix;
	}
	if (!prefix.endsWith('/')) {
		throw new Error(
			`Extension ${JSON.stringify(extensionId)} cannot list node-local keys by ${JSON.stringify(prefix)}: a `
			+ "prefix is either empty (every key this package wrote) or a group ending in '/', because the store "
			+ 'lists by group rather than by matching text.'
		);
	}
	assertLocalPathShape(extensionId, prefix.slice(0, -1), 'prefix');
	return prefix;
}
