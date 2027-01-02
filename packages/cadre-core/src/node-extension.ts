/**
 * The host interface a third-party package runs against when an operator loads it into a node
 * (docs/cadre/extensions.md → "Packages an operator loads on a machine").
 *
 * An **extension package** is a module an operator names in their machine's configuration. The
 * node loads it, and — only while the party's own `CadreControl.Extension` row makes that
 * extension live — hands it a {@link NodeExtensionContext}: the extension's tables, a signal when
 * another machine's data lands on a strand this machine stores, a node-local key-value slot, and
 * one request/response protocol surface on the party's control network. Everything in that context
 * is private to `CadreNode`, which is why this interface lives in cadre-core rather than in the
 * program that does the loading.
 *
 * Nothing here loads a module or reads a configuration file. `@serfab/cadre-cli` imports the
 * module and hands the already-imported object to `CadreNodeConfig.extensions`, which keeps the
 * repository's one sanctioned dynamic `import()` in that package and leaves this interface usable
 * by a program that bundles a package statically.
 *
 * ## Two layers of trust, and only one of them is bounded here
 *
 * A module runs **in the node's own process, with the host's full trust**: it can reach anything
 * the process can. An operator who installs one is trusting its author with the machine, exactly
 * as they would installing any other software on a server. That is why loading is the operator's
 * decision and nobody else's.
 *
 * What the context bounds is what a package can do with the **party's** data, and each bound is
 * structural rather than a convention:
 *
 *  - **No owner signer and no `signOwner`.** A package that could mint an owner approval under
 *    `Ext.<id>` would be acting as the person. An operator's choice to install a package is not
 *    the party's choice to let it sign for them. It can read the owner keys, to check an approval
 *    an owner's device stored on a row.
 *  - **No other extension unless the operator grants one.** An operator may grant a package other
 *    apps' extensions by id ({@link NodeExtensionEntry.extensionAccess}), and only then does the
 *    context carry {@link NodeExtensionContext.extensions}.
 *  - **No `CadreControl` handle.** The extension `Database` cannot see the control tables at all —
 *    the composition drops them from its catalog (docs/cadre/extensions.md → "What an extension
 *    is").
 *  - **No `CadreNode`, and no strand database unless the operator grants one.** By default a
 *    package cannot reach a strand: {@link NodeExtensionContext.onStrandActivity} reports a strand
 *    id, not a way to read that strand. An operator may grant a package the strands of named apps
 *    ({@link NodeExtensionEntry.strandAccess}), and only then does the context carry
 *    {@link NodeExtensionContext.strands}.
 *  - **No libp2p node.** {@link NodeExtensionContext.registerProtocol} is the only network
 *    surface, and the node builds the protocol id itself (`node-extension-protocol.ts`).
 *
 * ## A module is started, stopped and started again
 *
 * {@link NodeExtensionModule.start} may be called more than once over one process: the party
 * withdrawing and re-installing the extension's row stops and starts the package, and `cadre start`
 * replaces the whole `CadreNode` when an unclaimed node is claimed, which starts the same module
 * object against a fresh context. So a module must tolerate start → stop → start, and must keep
 * its per-run state on the context (or in fields it clears in `stop`) rather than in a
 * module-level variable, which is the obvious way to get this wrong.
 */

import type { Database } from '@quereus/quereus';
import type { Checker } from '@serfab/config-check';
import type { ExtensionDefinition, ExtensionHandle } from './extension-manager.js';
import type { SAppConfig } from './types.js';

/**
 * The host interface version this release serves. A module declares exactly this number as its
 * {@link NodeExtensionModule.hostApiVersion}; anything else is refused at load, because a package
 * built against another release's context would read fields that are not there.
 */
export const NODE_EXTENSION_API_VERSION = 2;

/** What a loaded extension package's module must export. */
export interface NodeExtensionModule {
	/** Exactly {@link NODE_EXTENSION_API_VERSION}. */
	readonly hostApiVersion: number;
	/**
	 * The extension this package is: its id, its schema text and the version that text declares.
	 * The `id` is what a party's `CadreControl.Extension` row must name for the package to run.
	 */
	readonly definition: ExtensionDefinition;
	/**
	 * Checks the operator's `options` for this package, in `@serfab/config-check`'s `Checker`
	 * shape, so a bad setting is reported with every other problem in the configuration file and
	 * fails the start. Absent: the package takes responsibility for its own options, and they
	 * reach {@link NodeExtensionContext.options} unchecked.
	 *
	 * Run by whoever loaded the module (`cadre-cli`), not by the host: the host is handed options
	 * that have already been checked.
	 */
	readonly checkOptions?: Checker<unknown>;
	/**
	 * Called when the party's live `Extension` row makes this package active. A throw disables
	 * this package and nothing else; the node goes on running.
	 */
	start(context: NodeExtensionContext): Promise<void> | void;
	/**
	 * Called before the context's `database` is closed — the party tombstoned the row, or the node
	 * is stopping — so a package that flushes on stop can still write. Bounded: a `stop` that has
	 * not returned within the host's stop timeout is logged and abandoned.
	 */
	stop?(): Promise<void> | void;
}

/** Everything one loaded extension package may reach. Built fresh for each `start`. */
export interface NodeExtensionContext {
	readonly extensionId: string;
	readonly partyId: string;
	/**
	 * This machine's control peer id: stable for the machine's life, and the id its `CadrePeer` row
	 * names, so another machine of the party can tell which machine a package's row came from.
	 */
	readonly peerId: string;
	/** The operator's options for this package, after {@link NodeExtensionModule.checkOptions}. */
	readonly options: unknown;
	/**
	 * The extension's own tables, as `<extensionId>.<Table>`. Every write is queued and
	 * acknowledged out of that queue (docs/cadre/extensions.md → "Writes are always queued").
	 */
	readonly database: Database;
	/** The extension handle's write queue, so a package can report what is still waiting. */
	readonly offline: ExtensionHandle['offline'];
	/**
	 * The party's live owner keys, as `ExtensionHandle.ownerKeys`: what a package checks an owner
	 * approval stored on one of its rows against (`buildExtensionApprovalMessage` gives the signed
	 * bytes; docs/cadre/extensions.md → "The trust boundary").
	 */
	ownerKeys(): Promise<ReadonlySet<string>>;
	/** This package's own slice of the node's local key-value store: node-local, never replicated. */
	readonly local: NodeExtensionLocalStore;
	/**
	 * Data another machine wrote landing on a strand this machine stores. Returns an unsubscribe;
	 * every listener is dropped when the package is stopped.
	 *
	 * A listener that throws disables this package — it runs on a timer with no remote trigger, so
	 * a throw there is a bug in the package rather than something a peer did.
	 */
	onStrandActivity(listener: (activity: NodeExtensionStrandActivity) => void): () => void;
	/**
	 * The strands of the apps the operator granted this package ({@link NodeExtensionEntry.strandAccess}),
	 * to claim and run SQL on (docs/cadre/extensions.md → "Strand access"). Absent without a grant.
	 */
	readonly strands?: NodeExtensionStrands;
	/**
	 * Other apps' extensions the operator granted this package ({@link NodeExtensionEntry.extensionAccess}),
	 * to read and write as this machine (docs/cadre/extensions.md → "Extension access"). Absent without a grant.
	 */
	readonly extensions?: NodeExtensionExtensions;
	/**
	 * Serve one request/response protocol under this extension's own id prefix: the node registers
	 * `/sereus/ext/<extensionId>/<name>` on the party's control network, where only authorized
	 * members of the party may open a stream. `name` is one lowercase segment and a three-part
	 * version, as in `notify/1.0.0`.
	 */
	registerProtocol(name: string, handler: NodeExtensionRequestHandler): Promise<void>;
	/**
	 * The party's other machines this one can reach now, by control peer id: connected, identified
	 * as serving the party's control database, and members of the party. Phones are among them
	 * while they are connected; a machine this one cannot reach is not.
	 */
	siblings(): readonly string[];
	/**
	 * Called with the new {@link siblings} whenever a machine joins or leaves them. Returns an
	 * unsubscribe; every listener is dropped when the package is stopped. A listener that throws
	 * disables this package, as an {@link onStrandActivity} listener's throw does.
	 */
	onSiblingsChanged(listener: (siblings: readonly string[]) => void): () => void;
	/**
	 * Send one request to this extension's `name` protocol on `peerId`, one of {@link siblings},
	 * and return its reply (docs/cadre/extensions.md → "One request/response protocol per name").
	 * Throws when `peerId` is not a sibling, does not run this package, the handler there throws,
	 * or no reply arrives within `timeoutMs`. That defaults to two round trips at the node's
	 * declared link round trip, which leaves the handler there no time of its own: a handler that
	 * does work before answering needs a longer `timeoutMs`.
	 */
	call(peerId: string, name: string, request: Uint8Array, options?: { readonly timeoutMs?: number }): Promise<Uint8Array>;
	log(message: string, ...args: unknown[]): void;
	warn(message: string, ...args: unknown[]): void;
	/** Aborted when the package is being stopped, before {@link NodeExtensionModule.stop} is called. */
	readonly signal: AbortSignal;
}

/**
 * One arrival: data this machine did not write, landing on a strand it stores.
 *
 * **There is no writer identity.** The storage change feed this is built on carries none
 * (`blocked/report-change-event-carries-no-writer-identity`), so a package cannot tell which
 * party, machine or person wrote what landed; one that needs to know reads the arriving rows
 * itself. Arrivals close together are folded into one report, and a strand this machine holds no
 * blocks of never produces one.
 */
export interface NodeExtensionStrandActivity {
	readonly strandId: string;
	/** The app the strand belongs to, when this node knows it. */
	readonly sAppId?: string;
	readonly at: Date;
}

/**
 * A package's reach into the strands of the apps its grant names. A strand of any other app is
 * refused by every method, as if this machine did not run it.
 */
export interface NodeExtensionStrands {
	/** The granted apps' strands this machine runs, claimed or as storage replicas. */
	list(): readonly NodeExtensionStrand[];
	/**
	 * Give a strand this machine runs the app's schema, as an app's claim does, so its `App`
	 * tables can be read and written here. Resolves once the strand is writable; a claim of the
	 * schema already attached does nothing.
	 *
	 * Throws when the strand is not of a granted app, `sApp.id` is not the strand's app, another
	 * claim on this machine holds the strand, or the strand refuses the schema
	 * (`AppSchemaRefusedError`, or `AppSchemaOutdatedError` when the strand already records a
	 * higher schema version). A refused claim leaves a storage replica as it was.
	 *
	 * A strand this package claimed goes back to being a storage replica when another member
	 * records a higher schema version, on a machine that hosts storage replicas; claim it again
	 * with the newer schema.
	 */
	claim(strandId: string, sApp: SAppConfig): Promise<void>;
	/**
	 * The strand's `Database`, its `App` tables included, woken first if it hibernates and once it
	 * is writable. Throws for a strand no claim on this machine gave its app's schema.
	 *
	 * Ask for it each time it is used: hibernation and every rebuild close the database and
	 * build a new one, and a statement on the old one fails.
	 */
	database(strandId: string, options?: { readonly timeoutMs?: number }): Promise<Database>;
}

/** One strand {@link NodeExtensionStrands.list} reports. */
export interface NodeExtensionStrand {
	readonly strandId: string;
	readonly sAppId: string;
	/** The schema attached here: from a claim on this machine, by this package or an app. Absent on a storage replica. */
	readonly claimed?: { readonly version: string; readonly schemaVersion: number };
}

/**
 * One request on an extension's own protocol. Returns the reply bytes, or `undefined` to answer
 * nothing and close. A throw is logged and resets the stream; it does not disable the package,
 * because one malformed request from one member is not a reason to stop serving the party.
 */
export type NodeExtensionRequestHandler = (
	request: Uint8Array,
	from: { readonly peerId: string },
) => Promise<Uint8Array | undefined> | Uint8Array | undefined;

/**
 * One package's slice of the node's local key-value store: the keys this machine keeps for itself,
 * which no other machine of the party ever sees. Each package has its own namespace inside the
 * store, so two packages cannot read or overwrite each other's keys.
 *
 * For anything the party's machines should share, write the extension's tables instead — this
 * store is lost with the machine.
 */
export interface NodeExtensionLocalStore {
	get(key: string): Promise<string | undefined>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
	/** Keys under `prefix`, as the package wrote them: the namespace prefix is stripped. */
	list(prefix: string): Promise<string[]>;
}

/** What one configured extension package is doing on this node, as `CadreNode.extensionStatus` reports it. */
export interface NodeExtensionStatus {
	/** The module specifier the operator configured. */
	readonly module: string;
	readonly extensionId: string;
	/**
	 * `active`: running for the party. `idle`: the party has no live `Extension` row for it, or the
	 * node could not open the extension yet. `failed`: the package threw.
	 */
	readonly state: 'active' | 'idle' | 'failed';
	/** Why it is idle, or how it failed. */
	readonly detail?: string;
}

/**
 * One extension package as the program that loaded it hands it to the node.
 *
 * The specifier and the module are separate because a package cannot know what an operator called
 * it: `module` is read from the configuration file and only ever reported back in
 * {@link NodeExtensionStatus.module}. cadre-core never resolves or imports it.
 */
export interface NodeExtensionEntry {
	/** The module specifier the operator configured — a package name or a path, already resolved and imported. */
	readonly module: string;
	/** The imported module's exports. */
	readonly exports: NodeExtensionModule;
	/**
	 * The options the operator wrote for this package, already checked by its own
	 * {@link NodeExtensionModule.checkOptions} where it has one. Handed to the package as
	 * {@link NodeExtensionContext.options} and never read here.
	 */
	readonly options?: unknown;
	/**
	 * The strands this package may reach ({@link NodeExtensionContext.strands}): `true` for every
	 * app's, or the app ids (`SAppConfig.id`) whose strands it may. Absent, the package reaches no
	 * strand. The operator's choice, because a package that can claim a strand can read and write
	 * the party's data in it.
	 */
	readonly strandAccess?: true | readonly string[];
	/**
	 * The other extensions this package may open ({@link NodeExtensionContext.extensions}): `true`
	 * for every extension, or their ids. Absent, it opens none. The operator's choice, for the
	 * reason {@link strandAccess} is.
	 */
	readonly extensionAccess?: true | readonly string[];
}

/**
 * A package's reach into the extensions its grant names. The package brings the definition: an
 * extension's schema text is the app's, recorded nowhere the party replicates.
 */
export interface NodeExtensionExtensions {
	/**
	 * The extension's tables, as `<id>.<Table>`, opened at `definition`'s version or at a newer one
	 * already open on this machine. Writes are queued as any extension's are. An older version open
	 * here is closed and opened again at this one, which ends the `Database` any other holder on
	 * this machine has for it.
	 *
	 * Throws when the id was not granted, the party has not installed the extension
	 * (`ExtensionNotInstalledError`), a loaded package runs as it at an older version, this machine
	 * still holds queued writes to the older version (try again once they reach the party), or the
	 * package is being stopped.
	 */
	open(definition: ExtensionDefinition): Promise<Database>;
}
