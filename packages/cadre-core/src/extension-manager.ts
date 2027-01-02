/**
 * The node's extensions: one `ExtensionHandle` per installed extension this machine has open, and
 * the rules that make installing and opening one safe (docs/cadre/extensions.md).
 *
 * An **extension** is a named, versioned set of tables one party has installed for itself: its own
 * Quereus `Database`, with its tables stored as Optimystic collections on the party's control
 * network, so they reach exactly the machines the control database reaches and nobody else. The
 * party's consent is a `CadreControl.Extension` row an owner signs in and an owner signs out; the
 * tables are composed by `connectToExtension` in `@serfab/quereus-plugin-sereus`. This module is
 * what `CadreNode` puts over the two.
 *
 * WHY THE REFUSALS. An extension's collections live on the control network, where a fork cannot be
 * healed (`tickets/blocked/forked-control-collection-sync-livelocks.md`): two machines that each
 * take one collection to the same revision with different content stay that way. Two steps can
 * create a collection, and each is refused while this machine is alone and the party has other
 * machines ({@link ExtensionManagerDeps.controlWriteCouldFork}):
 *
 *  - **install**, which commits an empty collection for every table the extension declares;
 *  - **the first open on each machine**, whose `apply schema` runs `create table` against a
 *    catalog this machine has no record in — a cold apply, which invents the same collections.
 *
 * Everything after that is a write, and a write is never committed alone: the extension's offline
 * queue is entered for the life of the connection and holds a transaction until one of the party's
 * own machines is reachable ({@link extensionCohortGate}).
 */

import debug from 'debug';
import { Database } from '@quereus/quereus';
import type { Libp2p } from '@libp2p/interface';
import type { BlockId, ICohortReachability, IRepo } from '@optimystic/db-core';
import type { IKVStore } from '@optimystic/db-p2p';
import {
  assertExtensionId,
  connectToExtension,
  type ExtensionConnection,
  type ExtensionOfflineController,
} from '@serfab/quereus-plugin-sereus';
import { buildExtensionApprovalMessage, type ControlDatabase } from './control-database.js';
import { describeThrown } from './describe-thrown.js';
import type { ExtensionWriteProgress } from './extension-write-progress.js';
import { discardQueued } from './strand-offline.js';
import type { OwnerSigner } from './owner-signer.js';
import type { InstalledExtension } from './types.js';

const log = debug('sereus:cadre:extensions');

/** What an application hands {@link ExtensionManager.install} and {@link ExtensionManager.open}. */
export interface ExtensionDefinition {
  /** The extension id: its Quereus schema name, collection-id segment and journal label (`assertExtensionId`). */
  readonly id: string;
  /**
   * The version {@link schema} declares. Exactly one of the schema's tables must carry it as the
   * `sereus.extensionSchemaVersion` tag; raised by the application with every change to the schema
   * (docs/cadre/extensions.md → "Versions").
   */
  readonly schemaVersion: number;
  /** `declare schema <id> { … }`, the whole text, with the version tag on exactly one table. */
  readonly schema: string;
}

/** An owner approval over one extension action ({@link ExtensionHandle.signOwner}). */
export interface ExtensionApproval {
  /** base64url Ed25519 public key of the owner key that approved — a live `CadreControl.OwnerKey`. */
  readonly ownerKey: string;
  /** base64url Ed25519 signature over `digest('Ext.<id>', action, partyId, ...fields)`. */
  readonly signature: string;
}

/**
 * One open extension, as the application holds it.
 *
 * There is deliberately no `close()`: two components of one app may hold the same handle for one
 * id, and either closing it under the other would leave the other writing to a released plugin.
 * The node closes every handle at `stop()`, and the party withdrawing its `Extension` row closes
 * one (`extension:uninstalled`).
 */
export interface ExtensionHandle {
  readonly id: string;
  readonly schemaVersion: number;
  /** The application's handle on the extension's tables: it reads and writes `<id>.<Table>`. */
  readonly database: Database;
  /**
   * The write queue: a strand's, minus the two methods that would leave it. Every commit on
   * {@link database} is acknowledged out of it (docs/strands/writes.md → "What a local
   * acknowledgement promises"), and the mode cannot be turned off.
   *
   * `acknowledge` a transaction that failed once the user has been told: until then the extension's
   * `extension-writes` action shows `write-failed` (docs/cadre/action-progress.md → "Extension writes").
   */
  readonly offline: ExtensionOfflineController;
  /**
   * Ask the node's owner signer to approve one action of THIS extension: an approval over
   * `digest('Ext.<id>', action, partyId, ...fields)`, with the domain built from the handle's own
   * id. `action` is the extension's own word for what is being approved, and a prompting owner
   * backend shows it to the user.
   *
   * An extension's own SQL cannot verify the result — `CadreControl.OwnerKey` is in another
   * `Database` — so an extension that wants a tamper-evident record stores the signer and the
   * signature on its row and verifies them in TypeScript against {@link ownerKeys}
   * (docs/cadre/extensions.md → "The trust boundary").
   *
   * @throws when this node holds no owner signer.
   */
  signOwner(action: string, fields: readonly string[]): Promise<ExtensionApproval>;
  /** The party's live owner keys, for an application verifying a stored {@link ExtensionApproval}. */
  ownerKeys(): Promise<ReadonlySet<string>>;
}

/** Why {@link ExtensionManager.install} refused before writing anything. */
export type ExtensionInstallRefusal = 'alone';

/** Why {@link ExtensionManager.open} refused. */
export type ExtensionOpenRefusal = 'alone';

/**
 * An install refused by name, before any write and before the owner was asked to approve. `code`
 * is for an app to switch on; the message is for a log and for the user.
 */
export class ExtensionInstallRefusedError extends Error {
  readonly code: ExtensionInstallRefusal;
  readonly extensionId: string;

  constructor(extensionId: string, code: ExtensionInstallRefusal) {
    super(`Cannot install extension ${JSON.stringify(extensionId)}: ${INSTALL_REFUSAL_REASON[code]}`);
    this.name = 'ExtensionInstallRefusedError';
    this.code = code;
    this.extensionId = extensionId;
  }
}

const INSTALL_REFUSAL_REASON: Record<ExtensionInstallRefusal, string> = {
  'alone': 'this machine can reach none of the party\'s other machines, and the empty collections an '
    + 'install creates would fork if another machine created them too; try again once one of the '
    + 'party\'s own machines is reachable',
};

/**
 * An open refused by name, with nothing created. Retryable: the caller tries again once one of the
 * party's own machines is reachable (`CadreNode.hasReachableControlSibling`, and the
 * `control:connected` event as the coarse signal).
 */
export class ExtensionOpenRefusedError extends Error {
  readonly code: ExtensionOpenRefusal;
  readonly extensionId: string;

  constructor(extensionId: string, code: ExtensionOpenRefusal) {
    super(`Cannot open extension ${JSON.stringify(extensionId)}: ${OPEN_REFUSAL_REASON[code]}`);
    this.name = 'ExtensionOpenRefusedError';
    this.code = code;
    this.extensionId = extensionId;
  }
}

const OPEN_REFUSAL_REASON: Record<ExtensionOpenRefusal, string> = {
  'alone': 'this is the FIRST open of it on this machine, which has to create the extension\'s tables '
    + 'in its own catalog, and this machine can reach none of the party\'s other machines — so the '
    + 'tables it created could fork the ones the installer created; try again once one of the party\'s '
    + 'own machines is reachable. Later opens on this machine need nobody.',
};

/** {@link ExtensionManager.open} for an id this party has no live `CadreControl.Extension` row for. */
export class ExtensionNotInstalledError extends Error {
  readonly extensionId: string;

  constructor(extensionId: string) {
    super(
      `Extension ${JSON.stringify(extensionId)} is not installed in this party: it has no live `
      + 'CadreControl.Extension row. An owner installs it with CadreNode.installExtension.'
    );
    this.name = 'ExtensionNotInstalledError';
    this.extensionId = extensionId;
  }
}

/**
 * This party's installed extensions could not be read at all, so no caller may act on "none
 * installed" — which is what an empty list would otherwise look like
 * (`ControlDatabase.queryExtensions` reports `read: 'failed'`).
 *
 * The one reachable cause: a party founded before control schema version 6 holds no collection for
 * the `Extension` table until an owner installs something, so the table's first read asks the
 * cohort to prove the block absent and fails while no machine of the party is reachable. Nothing
 * on this path may create the missing collection — doing so while alone is exactly the fork the
 * install refusal avoids (`backlog/feat-strand-tables-added-by-a-later-schema-get-their-collection`).
 */
export class ExtensionsUnreadableError extends Error {
  constructor() {
    super(
      'This party\'s installed extensions could not be listed: no machine of the party was reachable '
      + 'to answer the read, and this party holds no CadreControl.Extension collection of its own '
      + '(it was founded before control schema version 6). This is not "none installed" — try again '
      + 'once one of the party\'s own machines is reachable.'
    );
    this.name = 'ExtensionsUnreadableError';
  }
}

/**
 * An uninstall refused because the extension's write queue on this machine still holds
 * transactions. Nothing was written and nothing was discarded: the application was told each of
 * those writes was saved, so dropping them is the user's choice to make — the same rule a strand
 * leave applies (`StrandQueueNotEmptyError`).
 */
export class ExtensionQueueNotEmptyError extends Error {
  readonly extensionId: string;
  /** The queued transactions, by the `StampId()` each one's statements returned. */
  readonly transactionIds: readonly string[];

  constructor(extensionId: string, transactionIds: readonly string[]) {
    super(
      `Cannot uninstall extension ${JSON.stringify(extensionId)}: its write queue holds `
      + `${transactionIds.length} transaction(s) the party's machines have not taken yet `
      + `(${transactionIds.join(', ')}), so nothing was written. Show the user the unsent changes, then `
      + 'uninstall again with { discardQueued: true } to drop them, or once the handle\'s '
      + 'offline.whenDrained() resolves.'
    );
    this.name = 'ExtensionQueueNotEmptyError';
    this.extensionId = extensionId;
    this.transactionIds = transactionIds;
  }
}

/** An extension was asked for on a node whose control storage keeps nothing across a restart. */
export class ExtensionStorageUnavailableError extends Error {
  readonly extensionId: string;

  constructor(extensionId: string) {
    super(
      `Cannot run extension ${JSON.stringify(extensionId)}: this node has no control storage `
      + '(CadreNodeConfig.storage is not configured), so there is nowhere to journal the writes its '
      + 'always-on queue acknowledges, and a journal lost with the process would break that '
      + 'acknowledgement. Configure storage, or do not install extensions on this machine.'
    );
    this.name = 'ExtensionStorageUnavailableError';
    this.extensionId = extensionId;
  }
}

/** Options for {@link ExtensionManager.uninstall}. */
export interface ExtensionUninstallOptions {
  /**
   * Withdraw the queued writes that were never sent, then uninstall. Without it an uninstall
   * refuses with {@link ExtensionQueueNotEmptyError} while the queue holds any.
   */
  discardQueued?: boolean;
}

/** What {@link ExtensionManager} reads off its `CadreNode`. Every one of them can change per call. */
export interface ExtensionManagerDeps {
  /** The party id: registered as `party_id()` on each extension database, and bound into every approval. */
  readonly partyId: string;
  /** The control network name the extension's collections live on: `control-<partyId>`. */
  readonly networkName: string;
  /** The control node, and the repo it coordinates writes to its own blocks through. */
  readonly controlNode: () => { node: Libp2p; coordinatedRepo: IRepo };
  /** The control scope's key-value store, which an extension journals into; undefined with no storage configured. */
  readonly journal: () => Promise<IKVStore | undefined>;
  /** The control database: the `Extension` rows and the party's owner keys. */
  readonly controlDatabase: () => ControlDatabase;
  /** This node's owner signer, or null when none is wired. */
  readonly ownerSigner: () => OwnerSigner | null;
  /** Whether a control write made now could fork the party (`CadreNode.controlWriteCouldFork`). */
  readonly controlWriteCouldFork: () => Promise<boolean>;
  /** The control node's own reachability gate, which the extension's gate asks first. */
  readonly cohortReachability: () => ICohortReachability | undefined;
  /** Whether this machine reaches none of the party's machines, for the install's residual-window log. */
  readonly committedAlone: () => boolean;
  /** Told when an open handle was closed because the party withdrew the extension's row. */
  readonly onUninstalled: (id: string) => void;
  /** Counts what is written through each open extension toward the node's action records. */
  readonly writes: ExtensionWriteProgress;
}

/** One live extension: the handle the app holds, the definition it was opened under, and the composition behind it. */
interface OpenExtension {
  readonly handle: ExtensionHandle;
  /** Kept because the schema TEXT is not recoverable from the handle, and a move needs it ({@link ExtensionManager.opened}). */
  readonly definition: ExtensionDefinition;
  readonly connection: ExtensionConnection;
}

/** One extension this node has open, as {@link ExtensionManager.opened} reports it. */
export interface OpenedExtension {
  /** What it was opened with: its id, its schema text, and the version that text declares. */
  readonly definition: ExtensionDefinition;
  /** Its tables, as the application reads and writes them. */
  readonly database: Database;
}

export class ExtensionManager {
  /**
   * One entry per id, in flight or resolved, so two concurrent opens of one id build ONE
   * connection and a failed open leaves nothing behind. A resolved entry is also the "already
   * open" answer a second `open` returns.
   */
  private readonly extensions = new Map<string, Promise<OpenExtension>>();
  /**
   * One entry per {@link install} that has opened a handle and not yet recorded the party's
   * `Extension` row. Between those two steps the party has no live row for the id, so
   * {@link reconcileOpenExtensions} would read the install's own handle as consent withdrawn and
   * close the database the install is still committing through.
   */
  private readonly installing = new Set<string>();
  /**
   * Bumped on every claim and every release of {@link installing}, so a reconcile can tell whether
   * ANY install overlapped its read — including one that both claimed and released while that
   * read was in flight, and so is in the set at neither end of it.
   */
  private installingVersion = 0;
  /** The gate every extension's queue asks, and the handle this node pokes on its edges. */
  private readonly gate: ExtensionCohortGate;
  /**
   * One release callback per id ({@link registerRelease}), awaited before that id's handle is
   * closed. Empty on a node that loads no extension package, which is every app's node.
   */
  private readonly releases = new Map<string, () => Promise<void>>();
  private stopped = false;

  constructor(private readonly deps: ExtensionManagerDeps) {
    this.gate = extensionCohortGate(
      () => deps.cohortReachability(),
      () => deps.controlWriteCouldFork()
    );
  }

  /**
   * Install `def` in this party: give its tables their empty collections, then record the party's
   * consent as an owner-signed `CadreControl.Extension` row, and return the open handle.
   *
   * Collections BEFORE the row, because a machine that sees the row opens the extension, and a row
   * whose collections nobody has committed would send that machine to read blocks that do not
   * exist. The reverse order fails safe: collections with no row are opened by nobody, and
   * installing again finds them and commits nothing.
   *
   * An id this party already has a live row for is not installed twice — it is
   * {@link open}ed, so a repeat install from an app that cannot tell is a no-op.
   *
   * Refused with {@link ExtensionInstallRefusedError} `alone`, before any write, while a control
   * write could fork the party. NOTE: that check runs before the owner is asked to approve the
   * row, and the last connection can drop while the user approves; an install that still commits
   * alone is logged rather than made transactional, the same tradeoff `CadreNode.addOwner` takes
   * (docs/cadre/extensions.md → "Limits and accepted tradeoffs").
   *
   * NOTE: one id is not single-flight across the whole call. Two concurrent installs of the SAME
   * id each compose, and the second registration replaces the first, leaving that composition's
   * queue timer and transaction bridge with nothing to close them. `EdgeNode` cannot reach it (its
   * installs run in turn with one another, and the second then finds the row and opens instead); a
   * program holding `CadreNode` directly and installing one id from two places at once can. If
   * that turns up, make the claim {@link whileInstalling} takes the single-flight gate as well,
   * rather than only the reconcile's guard.
   *
   * @throws ExtensionInstallRefusedError, ExtensionsUnreadableError, or when this node holds no
   *   owner signer.
   */
  async install(def: ExtensionDefinition): Promise<ExtensionHandle> {
    assertExtensionId(def.id);
    const signer = this.requireOwnerSigner(`install extension ${def.id}`);
    if (await this.isInstalled(def.id)) {
      log('install(%s): the party already has a live row for it; opening instead', def.id);
      return await this.openInstalled(def);
    }
    if (await this.deps.controlWriteCouldFork()) {
      throw new ExtensionInstallRefusedError(def.id, 'alone');
    }
    return await this.whileInstalling(def.id, () => this.composeThenRecord(def, signer));
  }

  /**
   * Run `step` with `id` claimed in {@link installing}: claimed BEFORE the handle is registered, so
   * no reconcile can ever see the handle without the claim, and released once the row is written or
   * the install has cleaned up. The one place {@link installingVersion} is kept, so a claim cannot
   * be taken or dropped without counting it.
   */
  private async whileInstalling<T>(id: string, step: () => Promise<T>): Promise<T> {
    this.installing.add(id);
    this.installingVersion++;
    try {
      return await step();
    } finally {
      this.installing.delete(id);
      this.installingVersion++;
    }
  }

  /** The steps of {@link install} that run with the id claimed: the collections, then the party's row. */
  private async composeThenRecord(def: ExtensionDefinition, signer: OwnerSigner): Promise<ExtensionHandle> {
    const opened = await this.openOnce(def, () => new ExtensionInstallRefusedError(def.id, 'alone'));
    try {
      const committed = await opened.connection.createEmptyCollections(
        (durability) => this.deps.writes.collectionCreated(def.id, durability));
      log('install(%s): committed %d empty collection(s)', def.id, committed);
      await signer.approve(
        { partyId: this.deps.partyId, action: `Install extension ${def.id}` },
        (sign) => this.deps.controlDatabase().insertExtension(def.id, def.schemaVersion, signer.publicKey, sign)
      );
    } catch (error) {
      // The handle is this method's to clean up until it returns one: an app that never received
      // it cannot close it, and `stop()` is too late for a failed install to leave a queue timer
      // and a bridge subscription running on the party's control node.
      await this.closeHandle(def.id, 'failed install');
      throw error;
    }
    if (this.deps.committedAlone()) {
      log('install(%s) committed while ALONE (the last control connection dropped during the owner '
        + 'approval): the Extension row is local-only until the write-while-alone drain re-issues it.', def.id);
    }
    return opened.handle;
  }

  /**
   * Open `def` on this machine: compose its tables over the party's control node and return the
   * handle. One handle per id per node — an id this node already has open answers with the same
   * handle, so two components of one app share it.
   *
   * Refused with {@link ExtensionNotInstalledError} when the party has no live row for the id: an
   * extension's tables are only writable with the party's recorded consent.
   *
   * Refused with {@link ExtensionOpenRefusedError} `alone` when this is the FIRST open on this
   * machine and a control write could fork the party. A first open applies the extension's schema
   * to this machine's own catalog, exactly as every machine migrates its own control catalog, and
   * that apply runs `create table` — which would invent this machine's own copy of collections the
   * installer already created. A later open on the same machine hydrates its catalog instead,
   * invents nothing, and is never refused for being alone. It can still fail when the schema
   * declares a materialized view and a source row's block is out of reach (docs/cadre/extensions.md
   * → "Limits and accepted tradeoffs").
   */
  async open(def: ExtensionDefinition): Promise<ExtensionHandle> {
    assertExtensionId(def.id);
    // An id this node already has open needs no control read: the party's consent was confirmed
    // when it was opened, and withdrawing it closes the handle (`reconcileOpenExtensions`).
    // Except an id being installed here: its handle is registered before its collections and its
    // row are written, so it is not the party's yet. A loaded package handed it would write into
    // collections the install has yet to commit empty, and the install would fail under it.
    if (this.installing.has(def.id)) {
      throw new ExtensionNotInstalledError(def.id);
    }
    if (!this.extensions.has(def.id) && !(await this.isInstalled(def.id))) {
      throw new ExtensionNotInstalledError(def.id);
    }
    return await this.openInstalled(def);
  }

  /**
   * {@link open} for a package an operator granted another app's extension
   * (`NodeExtensionEntry.extensionAccess`): the handle at `def`'s version, or at a newer one already
   * open here, since a machine holding a newer version's catalog refuses to open an older one.
   *
   * An older version open here is closed and opened again at `def`'s, which ends the `Database`
   * every holder on this node has for it. Refused instead, leaving the older handle open, when a
   * loaded package runs as that extension (the handle is that package's, opened at the version it
   * was built for), or while this machine holds queued writes to the extension, whose rows a
   * schema change cannot be applied under until they reach the party.
   */
  async openAtLeast(def: ExtensionDefinition): Promise<ExtensionHandle> {
    assertExtensionId(def.id);
    const opened = await this.openedOrNothing(def.id);
    if (opened && opened.handle.schemaVersion >= def.schemaVersion) {
      return opened.handle;
    }
    if (opened) {
      if (this.releases.has(def.id)) {
        throw new Error(
          `Extension ${JSON.stringify(def.id)} is open on this node at schema version ${opened.handle.schemaVersion} for the `
          + `package that runs as it, and is not opened again at ${def.schemaVersion} under that package`
        );
      }
      const queued = opened.connection.offline.entries().length;
      if (queued > 0) {
        throw new Error(
          `Extension ${JSON.stringify(def.id)} is not opened at schema version ${def.schemaVersion} yet: this machine holds `
          + `${queued} queued write(s) to it at version ${opened.handle.schemaVersion}, which have to reach the party first`
        );
      }
      await this.closeHandle(def.id, `opened again at schema version ${def.schemaVersion}`);
    }
    return await this.open(def);
  }

  /**
   * {@link open} for an id the party's consent has already been confirmed for — the step
   * {@link install} shares when it finds a live row. The handle this node already has, if any, so
   * that is the only answer for an open id; otherwise one composition, cold-apply refusal and all.
   */
  private async openInstalled(def: ExtensionDefinition): Promise<ExtensionHandle> {
    const already = this.extensions.get(def.id);
    if (already) {
      return requireSameVersion(await already, def);
    }
    return (await this.openOnce(def, () => new ExtensionOpenRefusedError(def.id, 'alone'))).handle;
  }

  /**
   * Withdraw this party's consent for `id`: the owner-signed tombstone over its
   * `CadreControl.Extension` row, after which no machine of the party opens it and this node's own
   * handle is closed.
   *
   * The queue rules of a strand leave, for the same reason — the application has already told its
   * user those writes were saved:
   *
   *  - a queue holding transactions refuses with {@link ExtensionQueueNotEmptyError}, and nothing
   *    is written;
   *  - `discardQueued` withdraws what can be withdrawn and goes on. Optimystic refuses to withdraw
   *    a transaction already sent or being sent, and those are named in one warning and left in
   *    the journal;
   *  - the discard runs BEFORE the control write, so an uninstall refused afterwards leaves them
   *    discarded.
   *
   * **The stored collections stay.** Optimystic cannot drop a collection, so the tombstone hides
   * the extension rather than erasing it, and because collection ids are fixed by schema and table
   * name, installing the same id again RESUMES the same rows (docs/cadre/extensions.md → "Limits
   * and accepted tradeoffs").
   *
   * NOTE: only an extension open on this machine has a queue to check. Transactions left in the
   * journal by an extension this run never opened are not seen here, and stay in the journal with
   * nothing that will ever send them — the limit the doc records.
   */
  async uninstall(id: string, options: ExtensionUninstallOptions = {}): Promise<void> {
    assertExtensionId(id);
    const signer = this.requireOwnerSigner(`uninstall extension ${id}`);
    await this.settleQueueBeforeUninstall(id, options);
    const removed = await signer.approve(
      { partyId: this.deps.partyId, action: `Uninstall extension ${id}` },
      (sign) => this.deps.controlDatabase().removeExtension(id, signer.publicKey, sign)
    );
    if (!removed) {
      log('uninstall(%s): the party had no live row for it; nothing was written', id);
    }
    // Closed here rather than left to the `Extension` watch: the watch is the path for a tombstone
    // another machine wrote, and a handle that stays writable for the watch's coalescing window
    // after this node itself withdrew consent would accept writes the party has just disowned.
    // Reported like any other withdrawal, so an app component that holds the handle but did not
    // make this call learns of it the one way.
    await this.withdrawHandle(id, 'uninstalled here');
  }

  /**
   * Every extension this party has installed, in id order.
   *
   * @throws ExtensionsUnreadableError when the read reached no answer, never an empty list — an
   *   app that acted on "none installed" there would offer to re-install an extension the party
   *   already has (`ControlDatabase.queryExtensions`).
   */
  async list(): Promise<readonly InstalledExtension[]> {
    const { extensions, read } = await this.deps.controlDatabase().queryExtensions();
    if (read === 'failed') {
      throw new ExtensionsUnreadableError();
    }
    return extensions;
  }

  /**
   * Every extension this node has OPEN, in id order, each with the definition it was opened under.
   * The schema text is the part that matters: moving an extension into another party has to create
   * its tables there, and the text is an artefact of the application, recorded nowhere the party
   * replicates (`extension-move.ts`). So an extension this process never opened cannot be moved,
   * which is a limit the move reports rather than guesses around.
   *
   * An open still in flight is awaited; one that failed is left out, since it has no database.
   */
  async opened(): Promise<readonly OpenedExtension[]> {
    const open: OpenedExtension[] = [];
    for (const id of [...this.extensions.keys()].sort()) {
      const entry = await this.openedOrNothing(id);
      if (entry) {
        open.push({ definition: entry.definition, database: entry.handle.database });
      }
    }
    return open;
  }

  /**
   * Register `release` as the one thing awaited before `id`'s handle is closed — a tombstoned row,
   * an uninstall made here, or the node stopping. Returns a disposer that unregisters it.
   *
   * This exists for the node extension host (`node-extension-host.ts`), which runs a third-party
   * package against the handle: closing the `Database` under a running package would make its
   * `stop()` — the one chance it has to flush — write to a closed database, which silently loses
   * whatever it was holding. An app needs none of this: it holds the handle itself and is told
   * through `extension:uninstalled` afterwards.
   *
   * A throwing or hanging `release` must not strand the handle, so the close logs it and goes on;
   * bounding how long one may take is the registrant's own job.
   */
  registerRelease(id: string, release: () => Promise<void>): () => void {
    this.releases.set(id, release);
    return () => {
      if (this.releases.get(id) === release) {
        this.releases.delete(id);
      }
    };
  }

  /**
   * Sibling reachability or the party's membership changed: wake every queue waiting on the gate,
   * so a held transaction drains now rather than at its next recheck.
   */
  notifyCohortChanged(): void {
    this.gate.notifyChanged();
  }

  /**
   * An `Extension` or `Revocation` change landed: close every open handle whose row is gone, and
   * report each one. A read that reached no answer changes nothing — a party that cannot list its
   * extensions has not withdrawn any.
   *
   * The action record of an extension whose row is gone ends too, open here or not: with the party's
   * consent withdrawn nothing opens it again, so nothing else would ever end the record.
   */
  async reconcileOpenExtensions(): Promise<void> {
    const recorded = this.deps.writes.recorded();
    if (this.stopped || this.extensions.size + recorded.length === 0) {
      return;
    }
    // An install that has not yet written its row leaves the party no live row for its id, so a
    // read that overlapped one cannot tell that install's own handle from a withdrawn extension.
    // The count rather than a snapshot of the set, because an install that both claims and
    // releases while the read is in flight is in the set at neither end: any change at all
    // abandons the round, and the `Extension` watch's backstop runs another.
    const installingVersionBeforeRead = this.installingVersion;
    const { extensions, read } = await this.deps.controlDatabase().queryExtensions();
    if (read === 'failed') {
      log('reconcile: the party\'s extensions could not be read; keeping every open handle');
      return;
    }
    const live = new Set(extensions.map((extension) => extension.id));
    for (const id of new Set([...this.extensions.keys(), ...recorded])) {
      if (live.has(id) || this.installing.has(id)) {
        continue;
      }
      if (this.installingVersion !== installingVersionBeforeRead) {
        log('reconcile: an install overlapped the read, which may not show its row; keeping every open handle');
        return;
      }
      await this.withdrawHandle(id, 'its row is gone');
    }
  }

  /**
   * Close every open handle: whatever registered a release for it ({@link registerRelease}) first,
   * then the `Database`, then the composition's `shutdown`, which releases the queue before the
   * transaction bridge and the collection factory (`connectToExtension`). Called from
   * `CadreNode.cleanup` BEFORE the control database closes and the control node stops, since every
   * extension rides that node's repo and storage.
   */
  async closeAll(): Promise<void> {
    this.stopped = true;
    this.gate.stop();
    for (const id of [...this.extensions.keys()]) {
      await this.closeHandle(id, 'the node is stopping');
    }
  }

  /** Whether the party has a live `CadreControl.Extension` row for `id`. */
  private async isInstalled(id: string): Promise<boolean> {
    return (await this.list()).some((extension) => extension.id === id);
  }

  /**
   * Compose one extension and register it, single-flight per id. `refusal` builds the error a cold
   * apply is refused with while a control write could fork — the one step of a connect that can
   * create a collection.
   */
  private openOnce(def: ExtensionDefinition, refusal: () => Error): Promise<OpenExtension> {
    // {@link closeAll} releases the handles it finds and nothing registered after it, so an entry
    // added once it has run is a composition — a queue timer and a transaction bridge on the
    // party's control node — that nothing closes. Reached by an open whose control read was in
    // flight when the stop began, which is every open the node does not run in turn with its stop.
    if (this.stopped) {
      throw new Error(`Cannot open extension ${JSON.stringify(def.id)}: this node is stopping`);
    }
    const opening = this.compose(def, refusal);
    this.extensions.set(def.id, opening);
    // A failed open leaves no entry, so the next attempt composes afresh rather than re-reading
    // the same rejection. Attached before anyone awaits, so the removal cannot be missed.
    void opening.catch(() => {
      if (this.extensions.get(def.id) === opening) {
        this.extensions.delete(def.id);
      }
    });
    return opening;
  }

  /** The body of one open: the `Database`, the composition, and the handle over them. */
  private async compose(def: ExtensionDefinition, refusal: () => Error): Promise<OpenExtension> {
    const journal = await this.deps.journal();
    if (!journal) {
      throw new ExtensionStorageUnavailableError(def.id);
    }
    const { node, coordinatedRepo } = this.deps.controlNode();
    const database = new Database();
    let connection: ExtensionConnection;
    try {
      connection = await connectToExtension(database, {
        extensionId: def.id,
        networkName: this.deps.networkName,
        partyId: this.deps.partyId,
        libp2pNode: node,
        coordinatedRepo,
        schema: def.schema,
        schemaVersion: def.schemaVersion,
        journal,
        cohortReachability: this.gate,
        refuseColdApply: async () => {
          if (await this.deps.controlWriteCouldFork()) {
            throw refusal();
          }
        },
      });
    } catch (error) {
      // The composition releases its own plugin on every failure; the `Database` is this layer's.
      await database.close().catch((closeError: unknown) => {
        log('open(%s): closing the database of a failed connect failed: %s', def.id, describeThrown(closeError));
      });
      throw error;
    }
    log('Extension %s open at schema version %d', def.id, def.schemaVersion);
    const offline = this.deps.writes.follow(def.id, connection);
    return { handle: this.buildHandle(def, connection.database, offline), definition: def, connection };
  }

  /** The application's handle over one composed extension. */
  private buildHandle(def: ExtensionDefinition, database: Database, offline: ExtensionOfflineController): ExtensionHandle {
    return {
      id: def.id,
      schemaVersion: def.schemaVersion,
      database,
      offline,
      signOwner: async (action, fields) => {
        const signer = this.requireOwnerSigner(`approve "${action}" for extension ${def.id}`);
        const signature = await signer.approve({ partyId: this.deps.partyId, action }, (sign) =>
          sign(buildExtensionApprovalMessage(def.id, action, this.deps.partyId, fields)));
        return { ownerKey: signer.publicKey, signature };
      },
      ownerKeys: () => this.deps.controlDatabase().getOwnerKeys(),
    };
  }

  /** The queue rules of {@link uninstall}, run before anything is written. */
  private async settleQueueBeforeUninstall(id: string, options: ExtensionUninstallOptions): Promise<void> {
    const opened = await this.openedOrNothing(id);
    if (!opened) {
      return;
    }
    const queued = opened.connection.offline.entries().map((entry) => entry.transactionId);
    if (queued.length === 0) {
      return;
    }
    if (options.discardQueued !== true) {
      throw new ExtensionQueueNotEmptyError(id, queued);
    }
    const kept = discardQueued(opened.connection.offline);
    if (kept.length > 0) {
      console.warn(
        `[sereus] extension ${id}: uninstalling with ${kept.length} queued transaction(s) that could not `
        + `be discarded (${kept.join(', ')}): each was sent, or is being sent, and the party's machines may `
        + 'already hold it. They stay in this machine\'s offline journal.'
      );
    }
  }

  /** The open extension for `id`, or nothing — including when the open in flight for it failed. */
  private async openedOrNothing(id: string): Promise<OpenExtension | undefined> {
    const entry = this.extensions.get(id);
    return entry === undefined ? undefined : await entry.catch(() => undefined);
  }

  /**
   * The party withdrew `id`: end its action record, and close and report its handle if it is open here.
   *
   * The record ends BEFORE the close, which can take as long as a loaded package's release does. The
   * extension can be installed again meanwhile, and ending the record then would end the new one.
   * It ends after the claim, which waits out an open in flight: that open begins the record.
   */
  private async withdrawHandle(id: string, why: string): Promise<void> {
    const opened = await this.claimHandle(id);
    this.deps.writes.uninstalled(id);
    if (opened) {
      await this.closeClaimed(id, opened, why);
      this.deps.onUninstalled(id);
    }
  }

  /** Close and forget one id's handle, if there is one. */
  private async closeHandle(id: string, why: string): Promise<void> {
    const opened = await this.claimHandle(id);
    if (opened) {
      await this.closeClaimed(id, opened, why);
    }
  }

  /**
   * Take one id's handle out of {@link extensions}, to close it. Taken before the first await, so two
   * closes of one id — an uninstall here and the `Extension` watch's diff over the same tombstone —
   * cannot both release the composition and both report it. The loser gets nothing.
   */
  private async claimHandle(id: string): Promise<OpenExtension | undefined> {
    const opened = this.openedOrNothing(id);
    this.extensions.delete(id);
    return await opened;
  }

  /**
   * Release a handle from {@link claimHandle}. The `Database` goes first and the composition's
   * `shutdown` second, which is the order `connectToExtension` states: a write begun on a released
   * plugin re-subscribes a durability follower nothing releases.
   */
  private async closeClaimed(id: string, opened: OpenExtension, why: string): Promise<void> {
    log('Closing extension %s (%s)', id, why);
    // Before the `Database` goes: whatever holds this handle gets to put it down first. A failure
    // here is logged rather than thrown — a release that cannot finish must not leave the
    // composition's queue timer and transaction bridge running on the party's control node.
    await this.release(id, why);
    try {
      await opened.connection.database.close();
    } finally {
      // Always, even when the close threw: the queue's timer and the bridge's subscription live on
      // the party's control node and would outlast this handle.
      await opened.connection.shutdown();
    }
  }

  /** Run and forget the release callback registered for `id`, if any ({@link registerRelease}). */
  private async release(id: string, why: string): Promise<void> {
    const release = this.releases.get(id);
    if (!release) {
      return;
    }
    this.releases.delete(id);
    try {
      await release();
    } catch (error) {
      log('Releasing extension %s (%s) failed; closing it anyway: %s', id, why, describeThrown(error));
    }
  }

  /** The owner signer every install, uninstall and extension approval needs. */
  private requireOwnerSigner(action: string): OwnerSigner {
    const signer = this.deps.ownerSigner();
    if (!signer) {
      throw new Error(
        `Cannot ${action}: the owner signer is not initialized. Wire this node's owner key `
        + '(useOwnerSigner, or initializeSeedBootstrap for a key held in memory) first.'
      );
    }
    return signer;
  }
}

/** The handle {@link extensionCohortGate} returns: the gate, plus the two controls this node drives. */
export interface ExtensionCohortGate extends ICohortReachability {
  /** Wake every listener: sibling reachability or the party's membership changed. */
  notifyChanged(): void;
  /** Drop every listener; nothing wakes after it. */
  stop(): void;
}

/**
 * The gate every extension's write queue asks: the control node's own, closed also while a control
 * write could fork the party.
 *
 * In order, and the order matters: the node's own gate first, so Optimystic's "alone in this
 * block's cluster" judgement still applies and nothing below it is read when that is already
 * closed; then `couldFork`, which adds "and the party has machines this one cannot reach". A party
 * with no other authorized members passes, so a founder on its own commits at once.
 *
 * Simpler than a strand's `cohortGateWaitingForMachines`, and deliberately: every authorized
 * machine of the party holds the whole control database, so there is no per-strand membership to
 * read and no per-block cohort to compare against it. `controlWriteCouldFork` already counts the
 * party's machines.
 *
 * Absent node gate (a node built without one) means the fork check alone, which is the stricter of
 * the two for the case that matters — a party with other machines, none reachable.
 */
export function extensionCohortGate(
  inner: () => ICohortReachability | undefined,
  couldFork: () => Promise<boolean>
): ExtensionCohortGate {
  /** One entry per `onChange` call, so a listener subscribed twice is two subscriptions. */
  const listeners = new Set<{ readonly listener: () => void }>();
  /** The previous answer, so the log marks each change rather than each ask. */
  let lastAnswer: boolean | undefined;
  let stopped = false;
  const answer = (open: boolean, why: string): boolean => {
    if (open !== lastAnswer) {
      lastAnswer = open;
      log('extension gate %s: %s', open ? 'open' : 'closed', why);
    }
    return open;
  };
  return {
    async reachable(blockIds: readonly BlockId[]) {
      const nodeGate = inner();
      if (nodeGate && !(await nodeGate.reachable(blockIds))) {
        return answer(false, 'the control node\'s own gate is closed');
      }
      if (await couldFork()) {
        return answer(false, 'the party has machines this one cannot reach, so a commit could fork');
      }
      return answer(true, 'the party\'s machines are reachable, or it has none but this one');
    },
    onChange(listener: () => void) {
      if (stopped) {
        return () => undefined;
      }
      const releaseInner = inner()?.onChange?.(listener);
      const subscription = { listener };
      listeners.add(subscription);
      return () => {
        releaseInner?.();
        listeners.delete(subscription);
      };
    },
    notifyChanged() {
      for (const { listener } of [...listeners]) {
        try {
          listener();
        } catch (error) {
          log('an extension gate listener threw: %s', describeThrown(error));
        }
      }
    },
    stop() {
      stopped = true;
      listeners.clear();
    },
  };
}

/**
 * The open handle for `def`'s id, refusing one asked for under a different version: the caller
 * would otherwise be handed a `Database` running a schema version it did not ask for, and would
 * write rows under assumptions the open connection does not hold.
 */
function requireSameVersion(opened: OpenExtension, def: ExtensionDefinition): ExtensionHandle {
  if (opened.handle.schemaVersion !== def.schemaVersion) {
    throw new Error(
      `Extension ${JSON.stringify(def.id)} is already open on this node at schema version `
      + `${opened.handle.schemaVersion}, and cannot also be opened at ${def.schemaVersion}. One handle per `
      + 'id per node: stop the node, or open it at the version the rest of this process holds.'
    );
  }
  return opened.handle;
}
