import debug from 'debug';
import { toString as uint8ArrayToString } from 'uint8arrays';
import { TransactionActiveError } from '@quereus/quereus';
import type { Database, SqlValue } from '@quereus/quereus';
import { digest, sign, verify, generatePrivateKey, getPublicKey, randomBytes } from '@optimystic/quereus-plugin-crypto';
import { offlineControllerOf } from '@serfab/quereus-plugin-sereus';
import { inLocalStrandWrite } from './strand-local-write.js';
import type { SAppConfig } from './types.js';
import type { Ed25519KeyPair } from './ed25519-key.js';
import { canonicalDatetime } from './canonical-datetime.js';

const log = debug('sereus:cadre:strand-membership');

/**
 * The engine (rules-logic system) assumed to manage every strand. Persisted in
 * `Strand.Header.Engine`.
 *
 * PLACEHOLDER SEAM: there is no engine-selection mechanism yet — Quereus is the
 * only engine. When a real engine-config seam lands, the founder bootstrap should
 * read the strand's chosen engine from there instead of this constant. Documented
 * deliberately so the column is non-null and self-describing in the meantime.
 */
export const STRAND_ENGINE = 'quereus';

/**
 * The pinned engine version recorded in `Strand.Header.EngineVersion`. A pinned
 * string for the same reason as {@link STRAND_ENGINE}: it is a documented
 * placeholder until an engine-selection seam supplies the real running version.
 */
export const STRAND_ENGINE_VERSION = '0.1.0';

/**
 * The single-payload ed25519 signer the `Strand.Invite`/`Strand.ConsumedInvite`
 * handshake constraints verify against.
 *
 * Those constraints sign a single SHA-256 digest over a `'|'`-joined payload
 * (e.g. `InviteValid` verifies
 * `verify(digest(new.Key || '|' || coalesce(new.Expiration, '')), ...)`).
 * So the signer hashes the payload to raw bytes and ed25519-signs *those bytes*:
 * SQL `digest(...)`'s default output is base64url and `verify(...)`'s default
 * `inputEncoding` is base64url, so signer and verifier operate on identical bytes.
 * The membership/RBAC tables (Member/Manager/MemberPeer/Revocation) instead use
 * domain/action-tagged VARIADIC digests — see {@link signStrandApproval}.
 *
 * All strand keys are ed25519, so the explicit `'ed25519'` curve arg is mandatory
 * (the crypto plugin otherwise defaults to secp256k1). Mirrors the proven
 * `signItem` helper in the `rbac-signed-write` integration scenario.
 *
 * @param payload - The `'|'`-joined payload the matching constraint hashes.
 * @param privateKeyB64 - The signer's base64url ed25519 private seed.
 * @returns The base64url ed25519 signature over the payload's SHA-256 digest.
 */
export function signStrandPayload(payload: string, privateKeyB64: string): string {
  const hashBytes = digest([payload], 'sha256', 'bytes') as Uint8Array;
  return sign(hashBytes, privateKeyB64, 'ed25519', 'bytes', 'base64url', 'base64url') as string;
}

/**
 * The verifier counterpart to {@link signStrandPayload}.
 *
 * Mirrors what the single-payload `Strand.*` constraints compute:
 * `verify(digest(payload), signature, publicKey, 'ed25519')`.
 * SQL `digest`'s default output and `verify`'s default `inputEncoding`/`sigEncoding`/
 * `keyEncoding` are all base64url, so the off-engine check operates on the exact
 * same bytes the in-engine CHECK does. Used by the off-engine `MemberVerifier`
 * (pre-flight registration checks) so the on-engine constraint is not the only
 * place a member self-proof is validated.
 *
 * @param payload - The `'|'`-joined payload the matching constraint hashes.
 * @param signatureB64 - The base64url ed25519 signature to check.
 * @param publicKeyB64 - The base64url ed25519 public key to verify against.
 * @returns `true` iff the signature is valid for the payload under that key.
 */
export function verifyStrandPayload(payload: string, signatureB64: string, publicKeyB64: string): boolean {
  const payloadDigest = digest([payload], 'sha256', 'base64url') as string;
  return verify(payloadDigest, signatureB64, publicKeyB64, 'ed25519', 'base64url', 'base64url', 'base64url');
}

/**
 * Sign a domain/action-tagged `Strand.*` membership/RBAC approval.
 *
 * Every `Authorized` branch on `Member`/`Manager`/`MemberPeer`/`Revocation`
 * verifies a VARIADIC digest — `digest('<domain>', '<action>', <field>, ...,
 * <StampId>)` — whose leading two elements are fixed literals (the domain tag,
 * e.g. `'Strand.Member'`, and an action tag, e.g. `'add'`) and whose trailing
 * element is the row's per-incarnation StampId. The tags keep an approval from
 * verifying against any rule but the one it was minted for (the idiom of the
 * control layer's `buildAuthorizationMessage`); the StampId binding makes it
 * single-use — it authorizes exactly one incarnation of one row, and dies when
 * that row's stamp is retired into `Strand.Revocation`.
 *
 * The caller passes the digest elements exactly as the matching SQL constraint
 * lists them (each SQL argument = one array element), PRESERVING TYPE: the
 * crypto plugin's digest framing is type-tagged (INTEGER 1 and TEXT '1' encode
 * differently, deliberately), so `Manager.Authorized`'s promotion branch —
 * whose digest includes the INTEGER `new.Generation` — must be signed over the
 * NUMBER, not its string form. Integer `number` and `bigint` encode
 * identically in that framing, so JS-side numbers match however the engine
 * represents the SQL integer.
 *
 * Like {@link signStrandPayload}, the raw digest BYTES are ed25519-signed
 * directly, matching SQL `verify(...)`'s default base64url input decoding.
 *
 * @param fields - The digest elements, in constraint order (tags first, StampId last).
 * @param privateKeyB64 - The signer's base64url ed25519 private seed.
 * @returns The base64url ed25519 signature over the tagged digest.
 */
export function signStrandApproval(fields: ReadonlyArray<string | number>, privateKeyB64: string): string {
  const hashBytes = digest(fields, 'sha256', 'bytes') as Uint8Array;
  return sign(hashBytes, privateKeyB64, 'ed25519', 'bytes', 'base64url', 'base64url') as string;
}

/**
 * The verifier counterpart to {@link signStrandApproval}, standing to it exactly as
 * {@link verifyStrandPayload} stands to {@link signStrandPayload}: the same variadic
 * digest, computed as base64url rather than bytes, checked by `verify(...)`'s default
 * base64url decoding — so signer and verifier operate on identical bytes.
 *
 * `fields` must be passed exactly as the signer received them, PRESERVING TYPE (the
 * digest framing is type-tagged — see {@link signStrandApproval}).
 *
 * The on-engine `Authorized` constraints are the authority for rows; this is for the
 * off-engine checks that have no row to hang a constraint on — the closed-strand
 * admission proof (`strand-admission-proof.ts`), which is a live signature over a
 * domain-tagged statement rather than an approval for an insert.
 *
 * @param fields - The digest elements, in the same order the signer used.
 * @param signatureB64 - The base64url ed25519 signature to check.
 * @param publicKeyB64 - The base64url ed25519 public key to verify against.
 * @returns `true` iff the signature is valid for that digest under that key.
 * @throws If the crypto plugin rejects the signature or key encoding — a caller
 *   verifying UNTRUSTED input must contain that itself.
 */
export function verifyStrandApproval(
  fields: ReadonlyArray<string | number>,
  signatureB64: string,
  publicKeyB64: string
): boolean {
  const fieldsDigest = digest(fields, 'sha256', 'base64url') as string;
  return verify(fieldsDigest, signatureB64, publicKeyB64, 'ed25519', 'base64url', 'base64url', 'base64url');
}

/**
 * Mint a fresh per-row authorization nonce (StampId) for a `Strand.Member`,
 * `Strand.Manager`, or `Strand.MemberPeer` row.
 *
 * 256 bits of CSPRNG output, base64url-encoded — enough entropy that a future
 * legitimate stamp cannot be guessed and pre-planted into `Strand.Revocation`
 * (the `RowIsGone` comment in `schemas/strand.qsql` leans on exactly this).
 * Plain randomness, deliberately NOT the control layer's peer-derived
 * `generateStampId`: strand rows are not per-peer, so entropy alone carries
 * the uniqueness.
 *
 * @returns A fresh base64url stamp (43 chars for 32 bytes).
 */
export function generateStrandStampId(): string {
  // randomBytes' first arg is BITS, not bytes — 256 bits = 32 bytes.
  const bytes = randomBytes(256, 'bytes') as Uint8Array;
  return uint8ArrayToString(bytes, 'base64url');
}

// ── Write batches (every membership write is one indivisible transaction) ──────

/**
 * A membership writer that runs only in a transaction of its own found another
 * transaction already open on the strand database, and wrote nothing. Raised only
 * under `joinOpenTransaction: false` (see {@link StrandWriteOptions}) — the background
 * callers, which treat it as "the app is mid-transaction; try again later".
 */
export class StrandTransactionBusyError extends Error {
  constructor(options?: ErrorOptions) {
    super(
      'Another transaction is open on the strand database. This membership write runs only in a '
      + 'transaction of its own, so nothing was written; retry once that transaction closes.',
      options,
    );
    this.name = 'StrandTransactionBusyError';
  }
}

/**
 * A membership write refused because the strand's offline queue holds transactions its members
 * have not taken yet (docs/strands/writes.md → "Offline mode"). Every `Strand` table is network-acknowledged, and a
 * network-acknowledged commit made while transactions are queued waits for them to settle while
 * holding Quereus's execution lock, so every other statement on the strand database, the app's
 * included, would wait with it for up to the plugin's `networkCommitTimeoutMs`. Nothing was
 * written. Raised whether or not the write would have joined an open transaction: joining would
 * make the app's own commit wait the same way.
 */
export class StrandOfflineQueueBusyError extends Error {
  /** The queued transactions the write would have waited behind, in queue order. */
  readonly transactionIds: readonly string[];

  constructor(transactionIds: readonly string[]) {
    super(
      `The strand's offline queue holds ${transactionIds.length} transaction(s) its members have not taken yet `
      + `(${transactionIds.join(', ')}). A membership write is acknowledged by the strand's members and would `
      + 'wait behind them, holding the strand database, so nothing was written; await '
      + 'strand.database.offline.whenDrained() and retry.',
    );
    this.name = 'StrandOfflineQueueBusyError';
    this.transactionIds = transactionIds;
  }
}

/** Options every transactional membership writer accepts. */
export interface StrandWriteOptions {
  /**
   * Default true: when a transaction is already open on the database, run the writer's
   * statements inside it. The caller composes several writers in one transaction (e.g. a
   * resign + revoke pair that must land together) and owns its commit and rollback, so
   * the deferred constraints fire once, at the caller's commit.
   *
   * Background callers (the membership reconciler, the unpublish binding cleanup) pass
   * false: they share the database with the app and must never join a transaction
   * someone else opened, so the writer throws {@link StrandTransactionBusyError} instead.
   */
  joinOpenTransaction?: boolean;
}

/**
 * SQL statements, each terminated by `;`, plus the named parameters they bind. The unit
 * the writers assemble a batch from: a writer does every read, signature, and
 * `canonicalDatetime` first, and only then issues all its statements in ONE `db.exec`.
 */
interface StrandStatements {
  sql: string;
  params: Record<string, SqlValue>;
}

/**
 * Join statement fragments into one batch. Named parameters bind across the whole batch,
 * so each fragment builder uses its own parameter names; a name bound twice would
 * silently hand one fragment the other's value, so it throws instead.
 */
function combineStatements(...fragments: StrandStatements[]): StrandStatements {
  const params: Record<string, SqlValue> = {};
  for (const fragment of fragments) {
    for (const [name, value] of Object.entries(fragment.params)) {
      if (name in params) {
        throw new Error(`Strand write batch binds the parameter :${name} in two statements`);
      }
      params[name] = value;
    }
  }
  return { sql: fragments.map((fragment) => fragment.sql).join('\n'), params };
}

/**
 * Run `statements` as one indivisible transaction on the shared strand database.
 *
 * `exec(..., { transaction: true })` begins, runs, and commits or rolls back the whole
 * batch under a single hold of Quereus's execution mutex. That is what makes the
 * transaction indivisible on a `Database` the app shares with the background writers: no
 * other caller's statement can run inside it, so none is ever swept into a membership
 * write and lost when that write fails — not even a statement that fails before `commit`
 * (a primary-key collision, an immediate CHECK, a storage read error), whose rollback also
 * happens before the mutex is released. A hand-rolled `begin` / … / `commit` batch is not
 * equivalent, and a `beginTransaction()` / `exec` / `commit()` sequence even less so:
 * those are separate mutex acquisitions.
 *
 * Whether a transaction is already open is decided by the batch itself, under the mutex,
 * not by `getAutocommit()` beforehand: that reads false whenever another caller's
 * autocommit statement is merely in flight, which would make a background writer refuse
 * spuriously and a composing caller run its statements as separate autocommits.
 *
 * - The strand's offline queue holds transactions: {@link StrandOfflineQueueBusyError}, before
 *   anything runs, every writer and every option alike (see {@link refuseBehindOfflineQueue}).
 * - No transaction was open: the batch commits or fails as a unit, leaving nothing open.
 * - One was already open, so the batch refuses with `TransactionActiveError` having run
 *   nothing. With `joinOpenTransaction: false` that becomes a
 *   {@link StrandTransactionBusyError} (with the refusal as `cause`), and the open
 *   transaction — someone else's — is left alone. Otherwise the statements run inside it,
 *   and its owner commits or rolls back.
 */
async function execStrandTransaction(
  db: Database,
  statements: StrandStatements,
  options?: StrandWriteOptions,
): Promise<void> {
  refuseBehindOfflineQueue(db);
  // Marked as a write this machine is making, so the strand's arrival detector does not read the
  // change events this commit raises as another machine's activity and wake the party's phones for
  // this node's own membership write (`strand-local-write.ts`). This is the sole `db.exec` site for
  // a strand in the package, so wrapping it covers every write cadre-core makes of its own accord.
  // Outside the offline-queue refusal above, which runs nothing.
  return inLocalStrandWrite(db, () => runStrandTransaction(db, statements, options));
}

/** {@link execStrandTransaction}'s body: the batch, and the join-the-open-transaction retry. */
async function runStrandTransaction(
  db: Database,
  statements: StrandStatements,
  options?: StrandWriteOptions,
): Promise<void> {
  try {
    await db.exec(statements.sql, statements.params, { transaction: true });
    return;
  } catch (error) {
    if (!(error instanceof TransactionActiveError)) {
      throw error;
    }
    if (options?.joinOpenTransaction === false) {
      throw new StrandTransactionBusyError({ cause: error });
    }
  }
  // NOTE: the join retry cannot ask for `{ transaction: true }` — the point is to run INSIDE the
  // caller's transaction — so it is atomic only for as long as that transaction stays open. Every
  // joining caller today opens its transaction, awaits the writer, then commits, so the
  // transaction cannot close in the window between the refusal above and this line. If a caller
  // ever closes its transaction concurrently with a writer call it did not await, these statements
  // run as separate autocommit statements instead of one unit. The writers whose statements are
  // circularly dependent (`consumeInvite`'s Member + ConsumedInvite, every delete + its Revocation
  // tombstone) fail loudly on their own deferred checks in that case; a writer whose statements are
  // each valid alone (`admitManager`) could commit only the first. If a caller ever needs to write
  // membership rows without awaiting, give it `joinOpenTransaction: false` rather than relying on
  // this path.
  await db.exec(statements.sql, statements.params);
}

/**
 * Throw {@link StrandOfflineQueueBusyError} while the strand's offline queue lists any
 * transaction. `entries()` also lists the journaled ones a restore has not put back yet, and a
 * network-acknowledged commit waits behind those too.
 *
 * NOTE: racy by nature: an app commit queued between this check and the batch's `exec` makes the
 * membership commit wait behind it, for up to `networkCommitTimeoutMs`, holding the execution
 * lock. That is upstream's bounded wait in the rare case. If a frozen strand database is ever
 * traced to a membership write that slipped past this check, hold the app's writes during
 * membership commits instead.
 */
function refuseBehindOfflineQueue(db: Database): void {
  const queued = offlineControllerOf(db)?.entries() ?? [];
  if (queued.length > 0) {
    throw new StrandOfflineQueueBusyError(queued.map((entry) => entry.transactionId));
  }
}

/**
 * The `Strand.Revocation` tombstone insert that retires a deleted row's StampId.
 *
 * Always batched with the delete it accompanies — the guarded tables'
 * `RevocationRecorded` (deferred) requires the tombstone at commit, and
 * `Revocation.RowIsGone` (also deferred) requires the row to already be gone, so
 * the pair only ever lands together.
 *
 * `Revocation.Authorized` verifies the retire-tagged digest against a
 * PRE-transaction (`committed.Member`) row, so the retiree must have been a
 * member BEFORE this transaction. Every writer flow satisfies this: managers are
 * members, and a self-departing member is committed until this very transaction
 * removes it. Unlike the sibling tables' nullable contexts, `Revocation`'s
 * context is non-null — both fields are always supplied.
 *
 * @param tableName - Which guarded table the stamp belonged to.
 * @param stampId - The retired stamp.
 * @param retiree - The committed member filing the tombstone (the delete's own signer).
 */
function revocationStatement(
  tableName: 'Member' | 'Manager' | 'MemberPeer',
  stampId: string,
  retiree: Ed25519KeyPair,
): StrandStatements {
  return {
    sql: `insert into Strand.Revocation (TableName, StampId)
       with context MemberKey = :revocationSignerKey, Signature = :revocationSignature
       values (:revocationTable, :revocationStampId);`,
    params: {
      revocationSignerKey: retiree.publicKeyB64,
      revocationSignature: signStrandApproval(['Strand.Revocation', 'retire', tableName, stampId], retiree.privateKeyB64),
      revocationTable: tableName,
      revocationStampId: stampId,
    },
  };
}

/** Parameters for {@link bootstrapFounderMembership}. */
export interface FounderBootstrapParams {
  /** The strand id — written to `Header.Id`. */
  strandId: string;
  /** Strand type: `'o'` (open, Header only) or `'c'` (closed, Header+Member+Manager). */
  type: 'o' | 'c';
  /** The sApp config whose id/version/schemaVersion/schema/signature populate the Header. */
  sApp: SAppConfig;
  /**
   * The founder's derived strand keypair (from {@link strandMemberKeyPair}). Its
   * `publicKeyB64` becomes the founding `Member.Key` and `Manager.MemberKey`.
   * Required for a closed strand; ignored for an open strand.
   */
  founderKeyPair?: Ed25519KeyPair;
  /**
   * The public key derived from the strand row's SHARED `MemberPrivateKey` (the read
   * secret every joining party holds). When supplied for a closed strand, a
   * `Strand.Member` or `Strand.Manager` row holding it refuses the bootstrap with
   * {@link PreSplitStrandIdentityError} (see {@link assertNotPreSplitStrand}): nothing
   * seats that key since the per-party identity split, so its presence is exactly the
   * fingerprint of a strand founded before it. Omitted, no such check runs (a caller that
   * holds no shared key has nothing to compare against). Ignored for an open strand.
   */
  sharedMemberPublicKey?: string;
  /**
   * This machine's strand transport peer id. When supplied for a closed strand, the run that
   * seats the founding `Member` also writes this machine's `Strand.MemberPeer` binding in the
   * same transaction, instead of leaving it to the membership reconciler's first pass (a
   * commit of its own). Omitted, no binding is written here: a database with no transport,
   * or a node whose reconciler is disarmed. Ignored for an open strand.
   */
  founderPeerId?: string;
  /**
   * Commit an empty collection for every table the strand declares except the qualified
   * tables named, resolving to how many it committed: the composition's
   * `createEmptyCollections`. Run once, on the founding run that finds no `Header` — see
   * {@link createDeclaredCollections}.
   */
  createEmptyCollections: (except?: readonly string[]) => Promise<number>;
}

/**
 * A closed strand founded BEFORE the per-party identity split: its founding
 * `Strand.Member` (and, unless handed on, `Strand.Manager`) is the key derived from the
 * shared `MemberPrivateKey`, which every joining party holds, so any member can sign as
 * the founder. There is no repair — rewriting the membership cannot be trusted, since any
 * joiner could already have admitted or revoked anyone, or could race the rewrite — so
 * the strand must be recreated. Thrown by {@link assertNotPreSplitStrand} (a founder
 * bootstrap, or membership-invite issuance); the formation layer maps it to a
 * non-retryable rejection.
 */
export class PreSplitStrandIdentityError extends Error {
  constructor(readonly strandId: string) {
    super(
      `Closed strand ${strandId} was founded before per-party strand identity: its founding ` +
      'member key is derived from the shared MemberPrivateKey that every joining party holds, ' +
      'so any member can act as its founder. It cannot be repaired — recreate the strand ' +
      '(unpublish it and found a new one).',
    );
    this.name = 'PreSplitStrandIdentityError';
  }
}

/**
 * Count rows in a `Strand.*` table as seen by this database instance.
 *
 * The table name is a fixed literal supplied by this module (never user input),
 * so the interpolation is not an injection surface — it just keeps the singleton
 * insert-if-absent guards terse.
 */
async function strandTableCount(db: Database, table: 'Header' | 'Member' | 'Manager'): Promise<number> {
  for await (const row of db.eval(`select count(1) as Count from Strand.${table}`)) {
    return (row.Count as number) ?? 0;
  }
  return 0;
}

/**
 * Whether any `Strand.Revocation` row has ever retired a `Manager` seat — the
 * exact condition that permanently closes the founding branch of
 * `Manager.Authorized` (see the schema's bootstrap-branch comment). Unfiltered
 * scan + JavaScript comparison, the module's scan-not-seek idiom (rationale on
 * {@link scanMemberPeers}).
 *
 * NOTE: walks the whole append-only `Strand.Revocation` table when no `Manager`
 * tombstone is present (it returns on the first one it finds). Cheap at strand
 * scale; if membership churn ever makes that table large — the growth the
 * `Revocation` schema comment already flags, tracked by `debt-strand-tombstone-reap`
 * — this wants a stored "founding closed" marker rather than a scan per call.
 *
 */
async function strandHasManagerRevocation(db: Database): Promise<boolean> {
  for await (const row of db.eval('select TableName from Strand.Revocation')) {
    if (row.TableName === 'Manager') {
      return true;
    }
  }
  return false;
}

/** One founding row still missing: its qualified table and the statement that inserts it. */
interface FoundingRow {
  table: 'Strand.Header' | 'Strand.Member' | 'Strand.Manager' | 'Strand.MemberPeer';
  statements: StrandStatements;
}

/**
 * Commit an empty collection for every table the strand declares except `writtenTables`, so a
 * read of a table nobody has written is answered from local storage instead of asking the
 * block's cohort to prove the collection absent, and still answers with the other members
 * offline. Peer-join backfill hands these collections to every joiner. The founding
 * transaction's own tables are left out because its inserts create their collections anyway.
 *
 * Only while the Header is absent, and before the founding transaction writes it: a machine
 * cannot write to a strand before it holds the Header (`strand-first-sync-gate.ts`), so no other
 * machine can yet have created any of these collections and this cannot fork one. On a founder
 * restart the Header is present and this does not run; running it there could commit an empty
 * second history beside a table a joiner wrote while the founder was away. A crash between this
 * and the founding commit repeats it on the next run, which commits only the collections still
 * missing.
 *
 * NOTE: one `sync()` per collection, in sequence. Measured 2026-10-17 on a lone node over the
 * network transactor (`connectToStrand`, then the step alone, 3 runs each): a nine-table app
 * schema (20 collections with the strand's own) took 32–82 ms in memory and 465–486 ms on
 * `FileRawStorage`; the reference chat schema (13 collections) 19–30 ms and 298–350 ms. About
 * 23 ms per collection on disk, once per strand, before `foundStrand` returns. Leaving out the
 * founding transaction's tables brings the chat schema to 6 collections on a closed strand whose
 * founder binds its peer, and 12 on an open one. If founding latency starts to matter (slower
 * phone storage, much larger schemas), commit them as one batch through a coordinator, the way
 * the transaction bridge's `commitBatchLegacy` does.
 */
async function createDeclaredCollections(params: FounderBootstrapParams, writtenTables: readonly string[]): Promise<void> {
  const t0 = performance.now();
  const committed = await params.createEmptyCollections(writtenTables);
  log('Committed %d empty collections for strand %s in %dms',
    committed, params.strandId, Math.round(performance.now() - t0));
}

/**
 * The singleton `Strand.Header` insert.
 *
 * Every `Header` column but `sAppSchemaVersion` is NOT NULL (Quereus defaults
 * unqualified columns to NOT NULL), and all nine are supplied non-null; that one is
 * nullable only so the column could be added to existing strands. A missing
 * `sApp.signature` (dev `requireSignedSchemas:false`) coalesces to `''` rather than
 * inserting null. `Header` carries only `InsertOnly` + a singleton PK,
 * so the insert needs no `with context`.
 */
function headerRow(params: FounderBootstrapParams): FoundingRow {
  return {
    table: 'Strand.Header',
    statements: {
      sql: `insert into Strand.Header
         (Id, Type, sAppId, sAppVersion, sAppSchemaVersion, sAppSchema, sAppSignature, Engine, EngineVersion)
         values (:headerId, :headerType, :headerSAppId, :headerSAppVersion, :headerSAppSchemaVersion,
           :headerSAppSchema, :headerSAppSignature, :headerEngine, :headerEngineVersion);`,
      params: {
        headerId: params.strandId,
        headerType: params.type,
        headerSAppId: params.sApp.id,
        headerSAppVersion: params.sApp.version,
        headerSAppSchemaVersion: params.sApp.schemaVersion,
        headerSAppSchema: params.sApp.schema,
        headerSAppSignature: params.sApp.signature ?? '',
        headerEngine: STRAND_ENGINE,
        headerEngineVersion: STRAND_ENGINE_VERSION,
      },
    },
  };
}

/**
 * The founding `Strand.Member` insert.
 *
 * The empty PRE-transaction member set (`count(1) from committed.Member = 0`)
 * satisfies the bootstrap branch of `Member.Authorized`, so no signature is
 * needed — the context fields are explicit nulls. The branch also caps the
 * POST-image at one member, so it waives authorization for exactly this single
 * seat, never for a batch. The row still mints a fresh StampId — the column is
 * NOT NULL on every path; bootstrap only waives the SIGNATURE.
 */
function founderMemberRow(memberKey: string): FoundingRow {
  return {
    table: 'Strand.Member',
    statements: {
      sql: `insert into Strand.Member (Key, StampId)
         with context ManagerKey = null, ManagerSignature = null, MemberSignature = null
         values (:founderMemberKey, :founderMemberStampId);`,
      params: { founderMemberKey: memberKey, founderMemberStampId: generateStrandStampId() },
    },
  };
}

/**
 * The founding `Strand.Manager` insert, at `Generation = 0` — the root of the manager
 * lineage; the bootstrap branch of `Manager.Authorized` requires exactly that value, and
 * every later manager is seated at a strictly greater generation (see {@link addManager}).
 * No signature is needed (a fresh StampId is still minted — the column is NOT NULL).
 *
 * The bootstrap branch, `Manager.MemberExists` and `Manager.OnlyClosed` all have subqueries,
 * so they defer to commit and read the live `Member` and `Header` tables: a founding
 * `Manager` whose `Member` and `Header` are neither committed already nor in its own
 * transaction is rejected.
 */
function founderManagerRow(memberKey: string): FoundingRow {
  return {
    table: 'Strand.Manager',
    statements: {
      sql: `insert into Strand.Manager (MemberKey, Generation, StampId)
         with context ManagerKey = null, Signature = null
         values (:founderManagerKey, 0, :founderManagerStampId);`,
      params: { founderManagerKey: memberKey, founderManagerStampId: generateStrandStampId() },
    },
  };
}

/**
 * Whether the founding `Strand.Manager` still has to be seated: no manager exists and the
 * strand is not SEALED. A strand whose sole manager has {@link sealStrand}ed also has zero
 * `Manager` rows, but its founding branch is closed for good (the schema's bootstrap branch
 * requires no `Manager`-table `Revocation` row to exist). Seating it there would be
 * schema-rejected and turn every founder restart of a sealed strand into a loud failure — so
 * this mirrors the schema's own gate. A founding that never committed its Manager leaves no
 * Revocation rows at all, so that restart still completes the founding.
 */
async function founderManagerMissing(db: Database, strandId: string): Promise<boolean> {
  if (await strandTableCount(db, 'Manager') > 0) {
    log('Manager already present for strand %s; skipping founder Manager', strandId);
    return false;
  }
  if (await strandHasManagerRevocation(db)) {
    log('Strand %s has retired a manager seat (sealed); skipping founder Manager', strandId);
    return false;
  }
  return true;
}

/**
 * This machine's `Strand.MemberPeer` binding, unless there is no peer id to bind or the
 * binding is already present (a re-run after a torn founding commit).
 */
async function founderBindingIfAbsent(
  db: Database,
  founderKeyPair: Ed25519KeyPair,
  peerId: string | undefined,
): Promise<FoundingRow[]> {
  if (peerId === undefined) {
    return [];
  }
  if (await memberPeerStampId(db, founderKeyPair.publicKeyB64, peerId) !== undefined) {
    log('MemberPeer (%s, %s) already present; skipping founder binding', founderKeyPair.publicKeyB64, peerId);
    return [];
  }
  return [{ table: 'Strand.MemberPeer', statements: memberPeerInsertStatement(founderKeyPair, peerId) }];
}

/**
 * The closed strand's founding rows that are still missing, in Member → Manager → MemberPeer
 * order. Each is behind an insert-if-absent guard, so a re-run after a crash or a torn commit
 * writes only what is missing.
 *
 * The binding joins only a run that seats the founding `Member`. With a member row already
 * present the founder may since have left the strand or been removed, and
 * `MemberPeer.MemberExists` would then refuse the whole founding transaction; the membership
 * reconciler, which binds only once it sees this party's member row, writes it instead.
 */
async function missingClosedFoundingRows(
  db: Database,
  founderKeyPair: Ed25519KeyPair,
  params: FounderBootstrapParams,
): Promise<FoundingRow[]> {
  const memberKey = founderKeyPair.publicKeyB64;
  const seatsMember = await strandTableCount(db, 'Member') === 0;
  if (!seatsMember) {
    log('Member already present for strand %s; skipping founder Member', params.strandId);
  }
  const seatsManager = await founderManagerMissing(db, params.strandId);
  const binding = seatsMember ? await founderBindingIfAbsent(db, founderKeyPair, params.founderPeerId) : [];
  return [
    ...(seatsMember ? [founderMemberRow(memberKey)] : []),
    ...(seatsManager ? [founderManagerRow(memberKey)] : []),
    ...binding,
  ];
}

/**
 * Refuse a closed strand whose membership still holds the key derived from the shared
 * `MemberPrivateKey` (see {@link FounderBootstrapParams.sharedMemberPublicKey}). `Member`
 * is the primary probe — every manager is a member (`Manager.MemberExists`), so it also
 * catches a pre-split founder who handed management to another key and resigned, or a
 * sealed pre-split strand. `Manager` is probed too, for the partition case the schema
 * notes on `MemberExists` (a Manager row converged without its Member row). Cannot
 * misfire: nothing seats the shared-derived key since the split, and rows not yet loaded
 * read as absent.
 *
 * @throws {PreSplitStrandIdentityError} when a `Strand.Member` or `Strand.Manager` row is
 *   the shared-derived key.
 */
export async function assertNotPreSplitStrand(db: Database, strandId: string, sharedMemberPublicKey: string): Promise<void> {
  if (await memberStampId(db, sharedMemberPublicKey) !== undefined
    || await managerRow(db, sharedMemberPublicKey) !== undefined) {
    throw new PreSplitStrandIdentityError(strandId);
  }
}

/**
 * Founder-only one-time bootstrap of a strand's `Strand.*` membership/RBAC rows.
 *
 * Runs once at bring-up on the strand's FOUNDER (the party that provisioned and
 * published the strand). A joiner never calls this — it receives these rows via
 * Optimystic sync. It reads which founding rows are missing, then writes all of them in
 * ONE strand transaction. Every row is insert-if-absent, so a restart / founder
 * re-`addStrand` writes nothing, and a re-run after a failed or torn founding commit
 * writes only what is missing.
 *
 * On the run that finds no `Header`, it first commits an empty collection for every
 * table the `Strand` and `App` schemas declare except the ones the founding transaction
 * writes, so no read of a declared table ever needs another member to prove it empty
 * ({@link createDeclaredCollections}).
 *
 * Behavior by strand type:
 * - **Open (`'o'`)**: `Header` only. `Member`/`Manager`/`Invite` are `OnlyClosed` and
 *   would trip that constraint — they are skipped entirely.
 * - **Closed (`'c'`)**: `Header(Type='c')`, the founding `Member` and `Manager` (both
 *   `founderKeyPair.publicKeyB64`) and, when `founderPeerId` is supplied, this machine's
 *   `MemberPeer` binding. Every check that reads another founding row has a subquery, so
 *   it defers to commit and sees the whole transaction.
 *
 * A closed strand with no `founderKeyPair` throws: a closed strand with no founding
 * Manager could never admit anyone, so failing loudly here (which propagates out
 * of `StrandDatabase.initialize()` and triggers the runtime's rollback) is correct.
 *
 * A closed strand whose membership holds `sharedMemberPublicKey` throws
 * {@link PreSplitStrandIdentityError} before writing anything: the insert-if-absent
 * guards would otherwise skip over its pre-split founding rows and leave the shared
 * key seated. Checked only when the `Header` is already present: a strand founded before
 * the key split committed its Header first, alone, so a strand with no Header has none
 * of those rows.
 *
 * @param db - The strand's Quereus database (schema already applied).
 * @param params - Strand id/type, the sApp config for the Header, the composition's
 *   empty-collection step, and (closed only) the derived founder keypair, the
 *   shared-derived public key to refuse and this machine's peer id to bind.
 * @throws If `type === 'c'` and no `founderKeyPair` is supplied.
 * @throws {PreSplitStrandIdentityError} If `type === 'c'` and a `Strand.Member` or
 *   `Strand.Manager` row is `sharedMemberPublicKey`.
 */
export async function bootstrapFounderMembership(db: Database, params: FounderBootstrapParams): Promise<void> {
  const { strandId, type, founderKeyPair, sharedMemberPublicKey } = params;
  log('Founder bootstrap for strand %s (type %s)', strandId, type);

  // Validate BEFORE writing anything: a closed strand with no founder key must
  // fail without leaving a closed `Header` that has no founding Member/Manager
  // (such a strand could never admit anyone).
  if (type === 'c' && !founderKeyPair) {
    throw new Error(
      `Cannot bootstrap closed strand ${strandId}: no founder key pair derived from this party's ` +
      'StrandPartyKey. A closed strand needs a founding Member + Manager or it can never admit members.',
    );
  }
  const headerPresent = await strandTableCount(db, 'Header') > 0;
  if (headerPresent && type === 'c' && sharedMemberPublicKey !== undefined) {
    await assertNotPreSplitStrand(db, strandId, sharedMemberPublicKey);
  }

  const rows = [
    ...(headerPresent ? [] : [headerRow(params)]),
    ...(type === 'c' ? await missingClosedFoundingRows(db, founderKeyPair!, params) : []),
  ];
  if (!headerPresent) {
    await createDeclaredCollections(params, rows.map((row) => row.table));
  }
  if (rows.length === 0) {
    log('Strand %s is already founded; nothing to write', strandId);
    return;
  }
  // NOTE: a torn founding commit (some of the batch's collections saved, others not) can leave
  // the Header committed beside a founding table with no collection, which committing every
  // table's empty collection first used to rule out. A sibling machine of this party could then
  // create that collection itself (its reconciler binding its own peer into MemberPeer). The
  // re-run's guards, and this machine's reconciler, read each table before writing it, and a
  // networked read asks the cohort, so the healing write appends to the sibling's collection
  // unless the sibling is unreachable at that moment. A torn founding that saves this
  // machine's MemberPeer without its Member also leaves an orphaned binding, which every
  // machine's revocation enforcer (this one's and any joiner's) reads as a removed founder
  // until a later run of this bootstrap seats the Member. If torn founding commits are ever
  // observed, commit the founding tables a sibling writes (MemberPeer) as empty collections
  // before this batch again.
  await execStrandTransaction(db, combineStatements(...rows.map((row) => row.statements)));
  log('Founder bootstrap for strand %s wrote %s', strandId, rows.map((row) => row.table).join(', '));
}

// ── Invite issuance + consumption (the per-strand join handshake) ─────────────

/** Parameters for {@link issueInvite}. */
export interface IssueInviteParams {
  /**
   * The issuing manager's strand keypair. Its `publicKeyB64` must already be a
   * `Strand.Manager` row (the `InviteValid` constraint rejects a non-manager).
   */
  managerKeyPair: Ed25519KeyPair;
  /**
   * Optional invite expiry as epoch milliseconds. When set, it is canonicalised
   * via {@link canonicalDatetime} so the signed payload segment byte-matches the
   * `datetime`-coerced `Invite.Expiration` the deferred CHECK sees. When omitted,
   * the invite never expires and the signed segment is `''` (matching the schema's
   * `coalesce(new.Expiration, '')`).
   */
  expiration?: number;
}

/** The minted invite: a public key (the `Invite.Key`) plus its private seed. */
export interface IssuedInvite {
  /** The invite ed25519 PUBLIC key (base64url) — the `Invite.Key` primary key. */
  inviteKey: string;
  /**
   * The invite ed25519 PRIVATE seed (base64url). Handed out-of-band to the
   * invitee; whoever holds it can {@link consumeInvite} exactly once. NEVER
   * persisted in the strand — only the public key is.
   */
  invitePrivateKey: string;
}

/**
 * Issue a single-use invitation to join a closed strand.
 *
 * Generates a fresh invite ed25519 keypair (the public key becomes `Invite.Key`),
 * builds the constraint's payload (`Key || '|' || coalesce(Expiration, '')`), and
 * signs it TWICE: with the manager private key (→ `ManagerSignature`, proving
 * a manager issued it) and with the invite private key (→ `InviteSignature`,
 * proving the issuer actually holds the invite secret). Both signatures plus the
 * manager public key are bound as constraint context for the `Invite` insert.
 *
 * The returned `invitePrivateKey` is the only secret the invitee needs to redeem
 * the invite — it is NOT stored in the strand (only `Invite.Key`, the public half,
 * is). Single-use is enforced at consumption time: `ConsumedInvite`'s primary key
 * is `InviteKey`, so a given invite can be consumed at most once.
 *
 * @param db - The closed strand's database (founder already bootstrapped).
 * @param params - The issuing manager keypair and optional expiry.
 * @returns The invite public key and the out-of-band private seed.
 */
export async function issueInvite(db: Database, params: IssueInviteParams): Promise<IssuedInvite> {
  const { managerKeyPair, expiration } = params;

  const invitePrivateKey = generatePrivateKey('ed25519', 'base64url') as string;
  const inviteKey = getPublicKey(invitePrivateKey, 'ed25519', 'base64url', 'base64url') as string;

  // Canonicalise the expiry to the engine's stored `datetime` form so the signed
  // segment matches `new.Expiration` post-coercion; null expiry signs as ''.
  const expirationSegment = expiration == null ? '' : await canonicalDatetime(db, expiration);
  const expirationColumn = expiration == null ? null : expirationSegment;

  const payload = `${inviteKey}|${expirationSegment}`;
  const managerSignature = signStrandPayload(payload, managerKeyPair.privateKeyB64);
  const inviteSignature = signStrandPayload(payload, invitePrivateKey);

  await execStrandTransaction(db, {
    sql: `insert into Strand.Invite (Key, Expiration)
       with context ManagerKey = :managerKey, ManagerSignature = :managerSignature, InviteSignature = :inviteSignature
       values (:inviteKey, :expiration);`,
    params: { managerKey: managerKeyPair.publicKeyB64, managerSignature, inviteSignature, inviteKey, expiration: expirationColumn },
  });
  log('Issued invite %s (expires=%s)', inviteKey, expirationColumn ?? 'never');

  return { inviteKey, invitePrivateKey };
}

/** Parameters for {@link consumeInvite}. */
export interface ConsumeInviteParams {
  /** The `Invite.Key` (invite PUBLIC key, base64url) being redeemed. */
  inviteKey: string;
  /** The matching invite PRIVATE seed (base64url) received out-of-band. */
  invitePrivateKey: string;
  /** The joining member's ed25519 PUBLIC key (base64url) — the new `Member.Key`. */
  memberKey: string;
  /**
   * The instant (epoch ms) to compare against the invite's `Expiration` for the
   * `NotExpired` gate. Defaults to `Date.now()`; tests pin it so the comparison is
   * deterministic. Mirrors the control-layer `redeemInvitation`'s `nowMs` convention.
   */
  nowMs?: number;
}

/**
 * Redeem an invite to admit a new `Member`, atomically.
 *
 * `Member.Authorized`'s invite branch needs a `ConsumedInvite` row, while
 * `ConsumedInvite`'s `MemberExists` needs the `Member` row — a circular
 * dependency. Both are deferred (subquery-bearing) checks that evaluate
 * at COMMIT, so inserting `Member` then `ConsumedInvite` inside one explicit
 * transaction lets both rows exist when the deferred checks fire. This mirrors
 * `ControlDatabase.redeemInvitation` (Strand + FormationUsage in one txn).
 *
 * The `ConsumedInvite` insert carries an `InviteSignature` over
 * `InviteKey || '|' || MemberKey`, proving the consumer holds the invite private
 * key (the on-engine `ValidUsage` gate). The `Member` insert needs no member
 * signature — its admission is the existence of the matching `ConsumedInvite` —
 * but still mints a fresh StampId (NOT NULL on every path; a revoked-then-
 * re-invited member is a fresh incarnation under a fresh stamp).
 *
 * Single-use: `ConsumedInvite`'s primary key is `InviteKey`, so a second consume
 * of the same invite is rejected by the PK (a distinct layer from the control
 * network's `FormationUsage` single-use, which gates strand FORMATION, not the
 * per-strand member join enforced here).
 *
 * Expiry: the `ConsumedInvite.NotExpired` deferred check rejects redeeming an invite
 * whose `Expiration` is at or before `context.Now`. `Now` is supplied here as a
 * canonical-datetime string from `canonicalDatetime(db, nowMs)` — the SAME transform
 * `issueInvite` uses to store `Invite.Expiration` — so both sides of the schema's
 * `I.Expiration > context.Now` comparison are byte-identical canonical strings and
 * the lexical `>` orders chronologically at any granularity. (This intentionally
 * diverges from the control layer, which passes `Now` as a JS ISO string; Quereus
 * does not coerce context params, so an ISO `Now` would be compared lexically against
 * the canonical, T-separated `Expiration` and could mis-order near-same-instant
 * timestamps (due to a trailing `.000Z` suffix). The control tests only use far-future/far-past expiries, so that latent
 * skew never bites there — the strand layer avoids it outright.) A null `Expiration`
 * never expires. Like `ValidUsage`, `NotExpired` defers to commit, so an expired
 * invite rolls back the whole txn — neither the `Member` nor the `ConsumedInvite`
 * row survives.
 *
 * @param db - The closed strand's database.
 * @param params - The invite key/secret, the joining member's public key, and an
 *   optional `nowMs` instant for the expiry comparison (default `Date.now()`).
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If any constraint rejects (bad signature, missing invite, or an expired
 *   invite); the whole transaction rolls back (neither the `Member` nor the
 *   `ConsumedInvite` row survives).
 * @throws {StrandTransactionBusyError} Under `joinOpenTransaction: false`, when another
 *   transaction is open; nothing was written.
 */
export async function consumeInvite(
  db: Database,
  params: ConsumeInviteParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const { inviteKey, memberKey } = params;
  // Member first — admitted by the deferred invite branch (the matching ConsumedInvite
  // after it), so no manager signature is supplied.
  const member: StrandStatements = {
    sql: `insert into Strand.Member (Key, StampId)
       with context ManagerKey = null, ManagerSignature = null, MemberSignature = null
       values (:memberKey, :memberStampId);`,
    params: { memberKey, memberStampId: generateStrandStampId() },
  };
  await execStrandTransaction(db, combineStatements(member, await consumedInviteStatement(db, params)), options);
  log('Consumed invite %s -> member %s', inviteKey, memberKey);
}

/**
 * The `Strand.ConsumedInvite` marker row insert — the possession-plus-freshness proof
 * shared by {@link consumeInvite} (batched after its `Member` insert) and
 * {@link burnInvite} (alone, against an already-seated member).
 *
 * The invite signature covers `InviteKey || '|' || MemberKey` (the `ValidUsage` gate),
 * and "now" is canonicalised the same way {@link issueInvite} canonicalises
 * `Expiration`, so the schema's `I.Expiration > context.Now` compares like-for-like
 * canonical strings. Plain runtime Date.now() — the tess Workflow restriction is on
 * scripts, not libs.
 */
async function consumedInviteStatement(db: Database, params: ConsumeInviteParams): Promise<StrandStatements> {
  const { inviteKey, invitePrivateKey, memberKey, nowMs } = params;
  return {
    sql: `insert into Strand.ConsumedInvite (InviteKey, MemberKey)
       with context InviteSignature = :consumedSignature, Now = :consumedNow
       values (:consumedInviteKey, :consumedMemberKey);`,
    params: {
      consumedSignature: signStrandPayload(`${inviteKey}|${memberKey}`, invitePrivateKey),
      consumedNow: await canonicalDatetime(db, nowMs ?? Date.now()),
      consumedInviteKey: inviteKey,
      consumedMemberKey: memberKey,
    },
  };
}

/**
 * Burn an invitation against an ALREADY-SEATED member: insert the
 * `Strand.ConsumedInvite` row alone, naming the existing `Member.Key`, so the bearer
 * credential can never be spent by anyone else.
 *
 * The already-member arm of the bring-up membership reconciler
 * (`strand-membership-reconciler.ts`): a machine that finds its party's `Member` row
 * already present (a sibling machine redeemed the invitation's twin first, or a
 * manager admitted the party directly) may still hold an UNSPENT formation-delivered
 * invitation — a bearer credential whoever presents can join with. Every
 * `ConsumedInvite` constraint is satisfiable without a same-transaction `Member`
 * insert (`MemberExists` reads the live table), so this is one statement whose
 * deferred checks fire at its own commit. It seats nobody now or later:
 * `Member.Authorized`'s invite branch requires a same-transaction FRESH consumption,
 * so the row it leaves is exactly as inert as any other spent invitation's.
 *
 * @param db - The closed strand's database (the member already exists).
 * @param params - The invite key/secret and the EXISTING member's public key, plus the
 *   optional `nowMs` instant for the expiry gate (default `Date.now()`).
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If any constraint rejects — already consumed (the `InviteKey` primary key),
 *   cancelled, expired, or a sealed strand — or the cohort refuses the write. The
 *   reconciler routes these through the same classifier as a `consumeInvite` rejection:
 *   a dead invitation is dropped, a refused write keeps it staged for a retry.
 * @throws {StrandTransactionBusyError} Under `joinOpenTransaction: false`, when another
 *   transaction is open; nothing was tried, so the invitation is exactly as live as before.
 */
export async function burnInvite(
  db: Database,
  params: ConsumeInviteParams,
  options?: StrandWriteOptions,
): Promise<void> {
  await execStrandTransaction(db, await consumedInviteStatement(db, params), options);
  log('Burned invite %s against existing member %s', params.inviteKey, params.memberKey);
}

/**
 * Every value of `InviteKey` in one of the two invite-marker tables, as a `Set`.
 *
 * Unfiltered scan + JavaScript comparison, deliberately: `ConsumedInvite` and
 * `CancelledInvite` each have the single column `InviteKey` as their primary key, so
 * ANY where-equality on it is a FULL-PK predicate — which the optimystic virtual-table
 * module serves via a single-key point lookup that can MISS on a networked strand (the
 * argument {@link scanMemberPeers} makes in full). Reading the whole column and
 * comparing in JS depends only on the scan returning a SUPERSET of the live rows.
 *
 * The table name is a fixed literal supplied by this module (never user input), so the
 * interpolation is not an injection surface — same as {@link strandTableCount}.
 *
 * NOTE: every caller pays a WHOLE-column read — {@link cancelInvite}'s idempotence guard
 * reads all cancelled keys to answer one membership question, and
 * {@link listOutstandingInvites} reads both marker tables per call. Fine at strand scale
 * (a handful of invitations); if invite churn ever gets large this wants a real filtered
 * read, which in turn needs the networked point-lookup gap closed
 * (`debt-composite-pk-point-lookup-unreliable-untracked`).
 */
async function scanInviteKeys(db: Database, table: 'ConsumedInvite' | 'CancelledInvite'): Promise<Set<string>> {
  const keys = new Set<string>();
  for await (const row of db.eval(`select InviteKey from Strand.${table}`)) {
    keys.add(row.InviteKey as string);
  }
  return keys;
}

/** Parameters for {@link cancelInvite}. */
export interface CancelInviteParams {
  /**
   * The cancelling manager's strand keypair. Its `publicKeyB64` must be a
   * PRE-EXISTING `Strand.Manager` row — `CancelledInvite.Authorized` reads
   * `committed.Manager`, so a manager seated in the SAME transaction cannot cancel.
   */
  managerKeyPair: Ed25519KeyPair;
  /** The `Invite.Key` to kill. */
  inviteKey: string;
}

/**
 * Cancel an outstanding invitation, permanently: it may never be consumed.
 *
 * Files a `Strand.CancelledInvite` tombstone carrying a manager signature over
 * `digest('Strand.CancelledInvite', 'cancel', InviteKey)`. The digest binds the exact
 * invite key, so an approval minted for one invitation cannot cancel another.
 *
 * One row, one statement. `CancelledInvite.Authorized` is a deferred (subquery-bearing)
 * check, so it fires at the batch's commit, or at the caller's when it joins an open one.
 *
 * Insert-if-absent, matching {@link registerMemberPeer}'s and {@link revokeMember}'s
 * restart-safe shape: a repeat cancellation logs and returns rather than throwing on the
 * primary key. (Check-then-write is not atomic; the primary key is the real backstop —
 * the guard is for the sequential repeat/restart path.)
 *
 * Cancellation is what makes removal a re-entry gate: it is the `ConsumedInvite` insert
 * that `NotCancelled` blocks, and `Member.Authorized`'s invite branch needs a
 * same-transaction FRESH `ConsumedInvite` row, so a cancelled invitation rolls the whole
 * join back. Un-cancelling is impossible (`CancelledInvite.Immutable`) — to re-invite a
 * party, {@link issueInvite} a fresh invitation.
 *
 * Enumerate what there is to cancel with {@link listOutstandingInvites}: an invitation
 * names no invitee, so the strand cannot tell a manager WHICH invitations a departing
 * member holds. Invitee binding is tracked as `feat-strand-invitee-bound-invites`.
 *
 * @param db - The closed strand's database.
 * @param params - The cancelling manager's keypair and the invite key to kill.
 * @throws If `CancelledInvite.Authorized` rejects (a non-manager, a manager seated in
 *   this transaction, or an approval minted for a different invite key) or `OnlyClosed`
 *   rejects (an open strand); the insert rolls back, leaving no tombstone.
 */
export async function cancelInvite(db: Database, params: CancelInviteParams): Promise<void> {
  const { managerKeyPair, inviteKey } = params;

  if ((await scanInviteKeys(db, 'CancelledInvite')).has(inviteKey)) {
    log('Invite %s already cancelled; skipping', inviteKey);
    return;
  }

  const signature = signStrandApproval(
    ['Strand.CancelledInvite', 'cancel', inviteKey],
    managerKeyPair.privateKeyB64,
  );
  await execStrandTransaction(db, {
    sql: `insert into Strand.CancelledInvite (InviteKey)
       with context ManagerKey = :managerKey, ManagerSignature = :managerSignature
       values (:inviteKey);`,
    params: { managerKey: managerKeyPair.publicKeyB64, managerSignature: signature, inviteKey },
  });
  log('Cancelled invite %s by manager %s', inviteKey, managerKeyPair.publicKeyB64);
}

/** One redeemable invitation, as reported by {@link listOutstandingInvites}. */
export interface OutstandingInvite {
  /** The `Invite.Key` (invite public key, base64url). */
  inviteKey: string;
  /**
   * The expiry as the engine's canonical `datetime` string
   * (`YYYY-MM-DDTHH:MM:SS[.frac]`, no zone suffix — see {@link canonicalDatetime}), or
   * `null` for never-expires.
   *
   * Deliberately the STORED form, not the epoch-ms {@link IssueInviteParams.expiration}
   * takes: it is what compares like-for-like against another canonicalised instant, and
   * what the on-engine `NotExpired` gate sees. It is NOT a JS-parseable ISO instant —
   * pass it through the engine (or `canonicalDatetime`) rather than `Date.parse`.
   */
  expiration: string | null;
}

/**
 * The invitations that are still redeemable: neither consumed, nor cancelled, nor
 * expired at `nowMs`.
 *
 * `Strand.Invite` is insert-only and carries no state column, so "outstanding" is not a
 * property of the row — it is the `Invite` set minus the `ConsumedInvite` keys, minus
 * the `CancelledInvite` keys, minus anything whose `Expiration` has passed. All three
 * exclusions mirror gates a consume would hit anyway (`ConsumedInvite`'s primary key,
 * `NotCancelled`, `NotExpired`).
 *
 * Reads via unfiltered scans and compares in JavaScript — see {@link scanInviteKeys} for
 * why a full-PK where-equality is not reliable on a networked strand.
 *
 * Expiry is compared as `expiration > canonicalDatetime(nowMs)`: the same transform
 * {@link issueInvite} uses to STORE `Invite.Expiration`, so the string comparison orders
 * chronologically, and the same strict `>` the on-engine `NotExpired` gate uses (expiry
 * is exclusive — an invitation is dead at its expiry instant, not after it).
 *
 * This is the manager's enumeration side of {@link cancelInvite}, and the "door is open"
 * pre-flight behind `StrandMemberVerifier.isAuthorizedToJoin`.
 *
 * @param db - The closed strand's database.
 * @param nowMs - The instant (epoch ms) to compare expiries against; defaults to
 *   `Date.now()`. Tests pin it so the comparison is deterministic, mirroring
 *   {@link consumeInvite}'s `nowMs` convention.
 * @returns The redeemable invitations, in NO guaranteed order (the scans promise only a
 *   superset of the live rows, not a stable sequence — sort by `expiration` if order
 *   matters); empty if none.
 */
export async function listOutstandingInvites(db: Database, nowMs?: number): Promise<OutstandingInvite[]> {
  // Plain runtime Date.now() — the tess Workflow restriction is on scripts, not libs.
  const nowCanonical = await canonicalDatetime(db, nowMs ?? Date.now());
  const consumed = await scanInviteKeys(db, 'ConsumedInvite');
  const cancelled = await scanInviteKeys(db, 'CancelledInvite');

  const outstanding: OutstandingInvite[] = [];
  for await (const row of db.eval('select Key, Expiration from Strand.Invite')) {
    const inviteKey = row.Key as string;
    const expiration = (row.Expiration as string | null) ?? null;
    if (consumed.has(inviteKey) || cancelled.has(inviteKey)) {
      continue;
    }
    if (expiration != null && expiration <= nowCanonical) {
      continue;
    }
    outstanding.push({ inviteKey, expiration });
  }
  return outstanding;
}

// ── Member admission + removal (manager-admit, revoke, leave) ─────────────────

/**
 * The live StampId of the `Strand.Member` row keyed by `memberKey`, or
 * `undefined` if no such row is visible.
 *
 * `Member`'s primary key is the single `Key` column, so ANY where-equality on it
 * is a full-PK predicate — which the optimystic virtual-table module serves via a
 * single-key point lookup that can MISS on a networked strand (the same failure
 * mode {@link scanMemberPeers} documents). So this reads via an UNFILTERED scan
 * and compares the key in JavaScript: correctness depends only on the scan
 * returning a superset of the live rows — the weakest possible assumption about
 * the storage layer.
 */
async function memberStampId(db: Database, memberKey: string): Promise<string | undefined> {
  for await (const row of db.eval('select Key, StampId from Strand.Member')) {
    if (row.Key === memberKey) {
      return row.StampId as string;
    }
  }
  return undefined;
}

/**
 * Whether `memberKey` holds a live `Strand.Member` row, as seen by THIS database
 * instance — the membership probe behind the bring-up reconciler
 * (`strand-membership-reconciler.ts`). Reads via {@link memberStampId}'s unfiltered
 * scan + JavaScript compare (the {@link scanMemberPeers} argument for why a PK point
 * lookup is not reliable on a networked strand). Local visibility only: `false` can
 * mean "not replicated here yet", never a durable verdict about the strand.
 */
export async function isStrandMember(db: Database, memberKey: string): Promise<boolean> {
  return await memberStampId(db, memberKey) != null;
}

/**
 * Whether `memberKey` holds a live `Strand.Manager` row, as seen by THIS database instance:
 * the sibling of {@link isStrandMember} for the manager seat, which the party key rotation
 * driver (`strand-party-key-rotation.ts`) reads to know whether the party can seat its own
 * new key. Same unfiltered scan, same local-visibility caveat.
 */
export async function isStrandManager(db: Database, memberKey: string): Promise<boolean> {
  return await managerRow(db, memberKey) !== undefined;
}

/** Parameters for {@link addMemberByManager}. */
export interface AddMemberByManagerParams {
  /**
   * The admitting manager's strand keypair. Its `publicKeyB64` must be a
   * `Strand.Manager` row; it signs the add-tagged digest over the new member key
   * and its fresh stamp.
   */
  managerKeyPair: Ed25519KeyPair;
  /** The joining member's ed25519 PUBLIC key (base64url) — the new `Member.Key`. */
  memberKey: string;
}

/**
 * Admit a `Member` directly by manager signature — the sibling of the invite
 * path on `Member.Authorized`'s direct-manager branch.
 *
 * The constraint verifies the add-tagged digest
 * `digest('Strand.Member', 'add', new.Key, new.StampId)` against a pre-existing
 * (`committed.Manager`) row matching `context.ManagerKey`. The stamp is minted
 * fresh here and bound inside the signed digest, so the approval seats exactly
 * this incarnation: once the member is removed (retiring the stamp), the captured
 * approval can never re-seat it. No `ConsumedInvite` is involved: this is the
 * path a manager uses to seat a member it already trusts (e.g. a manager-side
 * enrollment that admits a party already authorised out-of-band).
 *
 * @param db - The closed strand's database.
 * @param params - The admitting manager keypair and the new member key.
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If `Member.Authorized` rejects (e.g. a non-manager key); the insert
 *   rolls back, leaving no `Member` row.
 */
export async function addMemberByManager(
  db: Database,
  params: AddMemberByManagerParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const { managerKeyPair, memberKey } = params;
  await execStrandTransaction(db, memberAddByManagerStatement(params), options);
  log('Admitted member %s by manager %s', memberKey, managerKeyPair.publicKeyB64);
}

/** The manager-signed `Strand.Member` insert behind {@link addMemberByManager}, under a fresh stamp. */
function memberAddByManagerStatement(params: AddMemberByManagerParams): StrandStatements {
  const { managerKeyPair, memberKey } = params;
  const stampId = generateStrandStampId();
  return {
    sql: `insert into Strand.Member (Key, StampId)
       with context ManagerKey = :memberAdmitterKey, ManagerSignature = :memberAdmitterSignature, MemberSignature = null
       values (:memberKey, :memberStampId);`,
    params: {
      memberAdmitterKey: managerKeyPair.publicKeyB64,
      memberAdmitterSignature: signStrandApproval(['Strand.Member', 'add', memberKey, stampId], managerKeyPair.privateKeyB64),
      memberKey,
      memberStampId: stampId,
    },
  };
}

/** Parameters for {@link revokeMember}. */
export interface RevokeMemberParams {
  /**
   * The revoking manager's strand keypair. Its `publicKeyB64` must be a
   * PRE-EXISTING `Strand.Manager` row (the manager-removal branch of
   * `Member.Authorized` reads `committed.Manager` — a manager seated in the same
   * transaction cannot authorize); it signs the remove-tagged digest over the
   * target row's key and live stamp, and files the accompanying tombstone.
   */
  managerKeyPair: Ed25519KeyPair;
  /** The `Member.Key` row to delete. */
  memberKey: string;
}

/**
 * Revoke a `Member` on the signature of an existing manager.
 *
 * Reads the target row's live StampId first (a quiet no-op if the row is already
 * absent — a repeated or restarted revocation should not throw), then runs ONE
 * transaction pairing the delete with its `Strand.Revocation` tombstone: the
 * schema's `Member.RevocationRecorded` requires the tombstone in the same
 * transaction, and the tombstone is what permanently retires the stamp so the
 * captured admission approval can never re-seat this incarnation.
 *
 * The manager-removal branch of `Member.Authorized` verifies the remove-tagged
 * digest `digest('Strand.Member', 'remove', old.Key, old.StampId)` against a
 * `committed.Manager` row matching `context.ManagerKey` — distinct from the
 * add-tagged admission payload, and bound to the live stamp, so neither a
 * captured admission nor a captured PRIOR removal (whose stamp differs) replays.
 *
 * A revoked member cannot re-admit itself off the invite it ALREADY SPENT: that
 * `ConsumedInvite` row is stale, and the invite branch requires a
 * same-transaction FRESH consumption. Re-admission normally takes a fresh
 * manager action ({@link addMemberByManager} or a new invite).
 *
 * An UNSPENT invite the revoked party holds is killed EXPLICITLY, by the manager
 * calling {@link cancelInvite} on it (enumerate the candidates with
 * {@link listOutstandingInvites}); a cancelled invitation can never be consumed,
 * and cancellation is permanent. This removal does NOT cascade into cancellation:
 * an invitation names no invitee, so there is nothing to match the removed member
 * against — the strand cannot tell which invitations were meant for it, or whether
 * it holds any. Binding an invitation to its invitee is tracked as
 * `feat-strand-invitee-bound-invites`.
 *
 * A manager must resign its `Manager` row before (or in the same transaction
 * as) losing membership — `Member.NotAManager` rejects un-membering a key that
 * still holds a Manager row. And the strand never drops to zero members
 * (`Member.MinOneMember`, a local-count floor with the cross-node caveat its
 * schema NOTE states).
 *
 * Inside a cadre runtime the removed party's machines are then refused at the
 * network layer by the strand's revoked-peer gate (`strand-revocation-enforcer.ts`),
 * which re-reads membership when this write commits on the runtime's own
 * `Database`. A caller that wants to await the cut follows the write with
 * `CadreNode.refreshRevocationEnforcement(strandId)`, which resolves after it.
 *
 * @param db - The closed strand's database.
 * @param params - The revoking manager keypair and the target member key.
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If `Member.Authorized` rejects (a non-manager or same-transaction
 *   signer), `Member.NotAManager` rejects (the target still holds a Manager
 *   row), or `Member.MinOneMember` rejects (the removal would empty the member
 *   set); the whole delete+tombstone transaction rolls back.
 */
export async function revokeMember(
  db: Database,
  params: RevokeMemberParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const { managerKeyPair, memberKey } = params;
  const stampId = await memberStampId(db, memberKey);
  if (stampId == null) {
    log('Member %s already absent; skipping revoke', memberKey);
    return;
  }
  const removal: StrandStatements = {
    sql: `delete from Strand.Member
       with context ManagerKey = :memberRemoverKey, ManagerSignature = :memberRemoverSignature, MemberSignature = null
       where Key = :memberKey;`,
    params: {
      memberRemoverKey: managerKeyPair.publicKeyB64,
      memberRemoverSignature: signStrandApproval(['Strand.Member', 'remove', memberKey, stampId], managerKeyPair.privateKeyB64),
      memberKey,
    },
  };
  await execStrandTransaction(
    db,
    combineStatements(removal, revocationStatement('Member', stampId, managerKeyPair)),
    options,
  );
  log('Revoked member %s by manager %s', memberKey, managerKeyPair.publicKeyB64);
}

/** Parameters for {@link leaveStrand}. */
export interface LeaveStrandParams {
  /**
   * The departing member's OWN strand keypair. Its `publicKeyB64` is the
   * `Member.Key` row being deleted; it self-signs the leave-tagged digest —
   * the self-departure branch verifies the signature against `old.Key` itself,
   * so only the departing key's holder can produce it — and files the
   * accompanying tombstone (it is still a committed member until this very
   * transaction removes it, which is what `Revocation.Authorized` checks). No
   * manager is involved.
   */
  memberKeyPair: Ed25519KeyPair;
}

/**
 * A member leaves the strand by deleting its own `Member` row.
 *
 * The self-departure branch of `Member.Authorized` verifies
 * `digest('Strand.Member', 'leave', old.Key, old.StampId)` against `old.Key`
 * itself via `context.MemberSignature`. The `'leave'` tag (vs the manager
 * branch's `'remove'`) is belt-and-braces only — the two branches verify against
 * different keys; the anti-replay fix is the stamp binding. Like
 * {@link revokeMember}, the live stamp is read first (absent row → quiet no-op)
 * and the delete pairs with its `Strand.Revocation` tombstone in one transaction.
 *
 * The same floors as {@link revokeMember} apply: a manager must resign first
 * (`NotAManager`) and the last member cannot leave (`MinOneMember`).
 *
 * Like {@link revokeMember}, inside a cadre runtime the write wakes the strand's
 * revoked-peer gate, which emits `strand:revoked` when it finds this node's own
 * peer id revoked; `CadreNode.refreshRevocationEnforcement(strandId)` awaits that
 * refresh.
 *
 * @param db - The closed strand's database.
 * @param params - The departing member's own keypair.
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If `Member.Authorized`, `Member.NotAManager`, or `Member.MinOneMember`
 *   rejects; the whole delete+tombstone transaction rolls back.
 */
export async function leaveStrand(
  db: Database,
  params: LeaveStrandParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const { memberKeyPair } = params;
  const memberKey = memberKeyPair.publicKeyB64;
  const stampId = await memberStampId(db, memberKey);
  if (stampId == null) {
    log('Member %s already absent; skipping leave', memberKey);
    return;
  }
  const departure: StrandStatements = {
    sql: `delete from Strand.Member
       with context ManagerKey = null, ManagerSignature = null, MemberSignature = :memberSignature
       where Key = :memberKey;`,
    params: {
      memberSignature: signStrandApproval(['Strand.Member', 'leave', memberKey, stampId], memberKeyPair.privateKeyB64),
      memberKey,
    },
  };
  await execStrandTransaction(
    db,
    combineStatements(departure, revocationStatement('Member', stampId, memberKeyPair)),
    options,
  );
  log('Member %s left the strand', memberKey);
}

// ── MemberPeer registration (a member binds its own network nodes) ─────────────

/** Parameters for {@link registerMemberPeer}. */
export interface RegisterMemberPeerParams {
  /**
   * The member's OWN strand keypair (`{ privateKeyB64, publicKeyB64 }`). Its
   * `publicKeyB64` becomes `MemberPeer.MemberKey` and it self-signs the binding —
   * `MemberPeer.Authorized` verifies the signature against `MemberKey` itself, so a
   * peer can only be registered by the very member it belongs to (no manager
   * involved). The founder passes its `strandMemberKeyPair`; an invited member
   * passes its own keypair. Typed as {@link Ed25519KeyPair} only for the shared
   * base64url keypair shape — no manager privilege is implied.
   */
  memberKeyPair: Ed25519KeyPair;
  /** The peer/node id (libp2p peer id string) to associate with the member. */
  peerId: string;
}

/**
 * Register a network node (`PeerId`) as acting on behalf of a member.
 *
 * The member self-signs the add-tagged digest
 * `digest('Strand.MemberPeer', 'add', new.MemberKey, new.PeerId, new.StampId)`
 * with its OWN key; the schema's `MemberPeer.Authorized` verifies that signature
 * against `new.MemberKey` — i.e. the member key itself — so only the member that
 * owns the key can register peers for it. The stamp is minted fresh here and
 * bound inside the digest, so a captured registration approval neither
 * re-registers a cleared binding (its stamp is retired) nor authorizes a removal
 * (wrong tag). A deferred `MemberExists` additionally requires the `Member` row
 * to already exist, so a peer for a non-member is rejected at commit.
 *
 * Insert-if-absent: a re-register on restart (or a redundant call) is a no-op. The
 * platform DOES reject a duplicate-PK insert, but a restart-safe re-register should
 * succeed quietly rather than throw, so the writer guards on existence instead of
 * catching. The guard ({@link memberPeerStampId}) scans the member's peers and compares
 * both key columns in JavaScript rather than seeking the composite primary key — see
 * {@link scanMemberPeers} for why a full-PK point lookup is not reliable on a networked
 * strand. A member may register multiple DISTINCT `PeerId`s (multi-device); each is its
 * own row (and its own stamp) under the same `MemberKey`.
 *
 * Peer DELETION is signature-checked too, not rejected outright: `Authorized` carries
 * distinct delete branches (self + manager), each over its own action-tagged digest
 * bound to the row's stamp. Both removal paths live in {@link removeMemberPeer}.
 * UPDATE is refused outright by `NoUpdate`: a re-binding is a remove plus a fresh
 * register (under a fresh stamp).
 *
 * @param db - The closed strand's database (the member already exists).
 * @param params - The member's own keypair and the peer id to bind.
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If `MemberPeer.Authorized`/`MemberExists` rejects (wrong signer, or no
 *   matching `Member` row); the insert rolls back, leaving no `MemberPeer` row.
 * @throws {StrandTransactionBusyError} Under `joinOpenTransaction: false`, when another
 *   transaction is open; nothing was written.
 */
export async function registerMemberPeer(
  db: Database,
  params: RegisterMemberPeerParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const { memberKeyPair, peerId } = params;
  const memberKey = memberKeyPair.publicKeyB64;

  if (await memberPeerStampId(db, memberKey, peerId) != null) {
    log('MemberPeer (%s, %s) already present; skipping', memberKey, peerId);
    return;
  }

  await execStrandTransaction(db, memberPeerInsertStatement(memberKeyPair, peerId), options);
  log('Registered MemberPeer (%s, %s)', memberKey, peerId);
}

/**
 * The self-signed `Strand.MemberPeer` insert binding `peerId` to the member, under a fresh
 * stamp bound into the add-tagged digest (see {@link registerMemberPeer}).
 */
function memberPeerInsertStatement(memberKeyPair: Ed25519KeyPair, peerId: string): StrandStatements {
  const memberKey = memberKeyPair.publicKeyB64;
  const stampId = generateStrandStampId();
  return {
    sql: `insert into Strand.MemberPeer (MemberKey, PeerId, StampId)
       with context Signature = :peerSignature, ManagerKey = null, ManagerSignature = null
       values (:peerMemberKey, :peerId, :peerStampId);`,
    params: {
      peerSignature: signStrandApproval(['Strand.MemberPeer', 'add', memberKey, peerId, stampId], memberKeyPair.privateKeyB64),
      peerMemberKey: memberKey,
      peerId,
      peerStampId: stampId,
    },
  };
}

/**
 * Yield every `(PeerId, StampId)` bound to `memberKey`, re-comparing the member key
 * in JavaScript.
 *
 * Deliberately does NOT filter on the full composite primary key. `MemberPeer`'s PK
 * is `(MemberKey, PeerId)`, so a `where MemberKey = ? and PeerId = ?` predicate puts
 * an equality on BOTH key columns — which the optimystic virtual-table module reports
 * as fully handled and serves via a single-key point lookup (one `find` descent), with
 * the SQL engine adding no filter of its own. On a networked strand that descent is not
 * reliable: a miss returns zero rows for a row that provably exists.
 *
 * Filtering on only the LEADING key column is a partial PK match, which the same module
 * explicitly declines to handle — it falls through to a table scan and the SQL engine
 * applies `MemberKey = ?` itself. No seek is involved, so no seek can miss. The member key
 * is then re-compared here in JavaScript, so correctness depends only on the scan returning
 * a SUPERSET of the matching rows — the weakest possible assumption about the storage layer.
 * The `where` clause only trims what crosses into JS — it is NOT pushed down (see the cost
 * note below) — so it is not a correctness dependency: a dropped or mis-applied predicate
 * cannot produce a row attributed to the wrong member.
 */
async function* scanMemberPeers(db: Database, memberKey: string): AsyncGenerator<{ peerId: string; stampId: string }> {
  // NOTE: because the predicate is not pushed down, the storage layer walks the WHOLE
  // MemberPeer table (every member's rows) per call and the SQL engine filters. Fine at
  // strand scale; if MemberPeer ever grows large, the fix is a reliable composite-key
  // seek, not a bigger scan.
  // NOTE: if a secondary index on MemberPeer.MemberKey is ever added, this query stops
  // being a scan and becomes an index seek — re-introducing the seek dependency this
  // shape exists to remove.
  for await (const row of db.eval(
    'select MemberKey, PeerId, StampId from Strand.MemberPeer where MemberKey = ?',
    [memberKey],
  )) {
    if (row.MemberKey === memberKey) {
      yield { peerId: row.PeerId as string, stampId: row.StampId as string };
    }
  }
}

/**
 * Every `PeerId` currently bound to `memberKey`, in storage order.
 *
 * The enumeration side of {@link removeMemberPeer}: a manager cleaning up after a
 * revocation knows only the departed member's key, never which devices it registered, so
 * cleanup is `listMemberPeers` then one `removeMemberPeer` per id. Reads only — the rows
 * it returns may name a `MemberKey` with no `Member` row (see the `MemberPeer` table NOTE
 * in the schema), so this is NOT a membership test.
 *
 * @param db - The closed strand's database.
 * @param memberKey - The `MemberPeer.MemberKey` to enumerate.
 * @returns The bound peer ids, empty if the member has none.
 */
export async function listMemberPeers(db: Database, memberKey: string): Promise<string[]> {
  const peerIds: string[] = [];
  for await (const peer of scanMemberPeers(db, memberKey)) {
    peerIds.push(peer.peerId);
  }
  return peerIds;
}

/**
 * The live StampId of the `MemberPeer` row for this `(MemberKey, PeerId)`, or
 * `undefined` if no such row is visible — doubling as the existence probe.
 *
 * NOTE: check-then-write is not atomic. Two nodes registering the same
 * (MemberKey, PeerId) concurrently can both observe "absent"; the primary key is the
 * real backstop. The existence half of this guard is for the sequential restart /
 * re-register path.
 */
async function memberPeerStampId(db: Database, memberKey: string, peerId: string): Promise<string | undefined> {
  for await (const peer of scanMemberPeers(db, memberKey)) {
    if (peer.peerId === peerId) {
      return peer.stampId;
    }
  }
  return undefined;
}

/** Parameters for the SELF branch of {@link removeMemberPeer}. */
export interface RemoveOwnPeerParams {
  /**
   * The member's OWN strand keypair. Its `publicKeyB64` is the `MemberPeer.MemberKey`
   * of the row being deleted, and it signs the remove-tagged digest
   * `digest('Strand.MemberPeer', 'remove', MemberKey, PeerId, StampId)` — the self
   * branch of `MemberPeer.Authorized` verifies against the row's own member key, so
   * no OTHER member's row is reachable this way, and the tag + stamp binding keep a
   * captured registration approval from doubling as a removal (and vice versa).
   */
  memberKeyPair: Ed25519KeyPair;
  /** The `PeerId` of the binding to delete. */
  peerId: string;
}

/** Parameters for the MANAGER branch of {@link removeMemberPeer}. */
export interface RemoveMemberPeerByManagerParams {
  /**
   * The clearing manager's strand keypair. Its `publicKeyB64` must be a PRE-EXISTING
   * `Strand.Manager` row (the manager branch reads `committed.Manager`, so a manager
   * seated in the same transaction cannot authorize); it signs the
   * manager-remove-tagged digest over the exact row and its live stamp, and files
   * the accompanying tombstone.
   */
  managerKeyPair: Ed25519KeyPair;
  /** The `MemberPeer.MemberKey` whose binding is being cleared. */
  memberKey: string;
  /** The `PeerId` of the binding to delete. */
  peerId: string;
}

/**
 * Either shape accepted by {@link removeMemberPeer}. A discriminated union rather than
 * one opaque keypair: the two branches sign DIFFERENT action tags (`'remove'` self vs
 * `'manager-remove'`), so each case carries exactly the fields its payload needs.
 */
export type RemoveMemberPeerParams = RemoveOwnPeerParams | RemoveMemberPeerByManagerParams;

/**
 * Delete a `MemberPeer` binding — either the member clearing its own, or a manager
 * clearing another member's.
 *
 * Reads the row's live StampId first (absent → quiet no-op, mirroring
 * {@link registerMemberPeer}'s insert-if-absent, so a repeated or restarted cleanup
 * is not a silent zero-row "success" the caller cannot distinguish from a real one),
 * then runs ONE transaction pairing the delete with its `Strand.Revocation`
 * tombstone — `MemberPeer.RevocationRecorded` requires it, and the retirement is
 * what keeps the captured registration approval from re-binding the cleared row.
 *
 * `MemberPeer` rows do NOT cascade when the member is revoked (`MemberExists` runs on
 * insert only, and nothing deletes them), so a removed member's peer bindings survive
 * as orphans — enumerate them with {@link listMemberPeers}, which is how a manager
 * discovers what to clear. The MANAGER branch is the only way an orphan is ever cleared:
 * the self branch requires a `committed.Member` row for the key it verifies against, so a
 * party's departed key cannot erase the denial its own orphan carries
 * ({@link refuseOrphanSelfClear}). That is judged against the WRITER's own view, as every
 * `committed.` lookup in this schema is, so a replica that has not yet applied the member's
 * departure still accepts the delete and replicates it — which is why the membership
 * reconciler re-reads the party's control record before clearing rather than leaning on this
 * (`strand-membership-reconciler.ts` → step 5). A member being removed against its will has
 * no reason to cooperate, which is why the manager branch exists at all.
 *
 * The manager branch is deliberately NOT gated on the member already being gone: a
 * manager may clear a still-present member's binding too, matching "any manager can
 * remove any member". It verifies the manager-remove-tagged
 * `digest('Strand.MemberPeer', 'manager-remove', old.MemberKey, old.PeerId, old.StampId)`
 * against a `committed.Manager` row; the self branch verifies the remove-tagged
 * sibling against the row's own member key.
 *
 * Cleanup is an explicit follow-up call by the revoking manager, never a cascade inside
 * {@link revokeMember}: a revocation that also had to clear an unbounded number of peer
 * rows in the same transaction would couple two concerns and make its failure modes
 * harder to reason about.
 *
 * @param db - The closed strand's database.
 * @param params - Either the owning member's keypair, or a manager's keypair plus the
 *   target member key.
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If `MemberPeer.Authorized` rejects (neither branch satisfied), or if the row
 *   is still present after the delete (see the point-lookup note below).
 * @throws If the SELF branch is asked to clear an ORPHANED binding
 *   ({@link refuseOrphanSelfClear}); nothing was written.
 * @throws {StrandTransactionBusyError} Under `joinOpenTransaction: false`, when another
 *   transaction is open; nothing was written.
 */
export async function removeMemberPeer(
  db: Database,
  params: RemoveMemberPeerParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const memberKey = 'memberKeyPair' in params ? params.memberKeyPair.publicKeyB64 : params.memberKey;
  const { peerId } = params;

  const stampId = await memberPeerStampId(db, memberKey, peerId);
  if (stampId == null) {
    log('MemberPeer (%s, %s) already absent; skipping', memberKey, peerId);
    return;
  }
  if ('memberKeyPair' in params) {
    await refuseOrphanSelfClear(db, memberKey, peerId);
  }

  const removal = 'memberKeyPair' in params
    ? ownMemberPeerRemovalStatements(params, stampId)
    : memberPeerRemovalByManagerStatements(params, stampId);
  await execStrandTransaction(db, removal, options);

  // NOTE: the delete's `where` puts an equality on BOTH composite-PK columns, which the
  // optimystic vtab module serves via a single-key seek that can MISS on a networked
  // strand (see scanMemberPeers' doc). A missed seek deletes zero rows and still
  // reports success. `Revocation.RowIsGone` now catches that first — the tombstone filed
  // in the same transaction refuses to retire a stamp whose row is still visible, so the
  // commit above fails loudly and this re-check is belt-and-braces behind it. Tracked as
  // `debt-composite-pk-point-lookup-unreliable-untracked`; this is an availability
  // failure mode, never a security one (a miss removes nothing, it never over-removes).
  if (await memberPeerStampId(db, memberKey, peerId) != null) {
    throw new Error(`MemberPeer (${memberKey}, ${peerId}) still present after delete`);
  }
  log('Removed MemberPeer (%s, %s)', memberKey, peerId);
}

/**
 * Refuse a SELF clear of an ORPHANED binding with a message that names the rule, ahead of the
 * bare `CHECK constraint failed: Authorized` the schema would answer with. The rule is the
 * schema's, not this guard's: an orphan is the strand's only replicated record that the peer id
 * is denied (`strand-revocation-enforcer.ts`), so only the manager branch clears one — and after
 * a party replaces its membership key, the departed key is still held by every machine of that
 * party.
 *
 * Skipped while a transaction is open, where the live `Member` table may already show the
 * caller's own `leaveStrand`: the schema's branch reads `committed.Member`, so clearing a
 * binding and leaving in ONE transaction is allowed in either statement order, and a guard that
 * only improves a message must not narrow that. `getAutocommit()` can read false while another
 * caller's autocommit statement is merely in flight ({@link execStrandTransaction}), which costs
 * nothing here — the fallback is the schema's own rejection.
 */
async function refuseOrphanSelfClear(db: Database, memberKey: string, peerId: string): Promise<void> {
  if (!db.getAutocommit() || await isStrandMember(db, memberKey)) {
    return;
  }
  throw new Error(
    `MemberPeer (${memberKey}, ${peerId}) is orphaned: its Member row is gone, and an orphaned `
    + 'binding is the strand\'s record that the peer id is denied, so only a manager can clear it '
    + '(removeMemberPeer\'s manager branch)'
  );
}

/** The self branch: the owning member signs the remove-tagged digest + tombstone. */
function ownMemberPeerRemovalStatements(params: RemoveOwnPeerParams, stampId: string): StrandStatements {
  const { memberKeyPair, peerId } = params;
  const memberKey = memberKeyPair.publicKeyB64;
  const removal: StrandStatements = {
    sql: `delete from Strand.MemberPeer
       with context Signature = :peerSignature, ManagerKey = null, ManagerSignature = null
       where MemberKey = :peerMemberKey and PeerId = :peerId;`,
    params: {
      peerSignature: signStrandApproval(['Strand.MemberPeer', 'remove', memberKey, peerId, stampId], memberKeyPair.privateKeyB64),
      peerMemberKey: memberKey,
      peerId,
    },
  };
  return combineStatements(removal, revocationStatement('MemberPeer', stampId, memberKeyPair));
}

/**
 * The manager branch: a manager signs the manager-remove-tagged digest + tombstone.
 *
 * NOTE: clearing an ORPHANED binding (one whose member was already removed) also
 * forgets the NETWORK DENIAL of that peer id. The orphaned `MemberPeer` row IS
 * the record the strand revoked-peer gate derives its deny set from
 * (`strand-revocation-enforcer.ts`) — the `Strand.Revocation` tombstone keeps
 * only the stamp, not the peer id — so once the orphan is cleared, remaining
 * members' nodes resume answering and dialing that peer. Only clear a binding
 * that should never have existed, or a peer that is truly gone.
 */
function memberPeerRemovalByManagerStatements(
  params: RemoveMemberPeerByManagerParams,
  stampId: string,
): StrandStatements {
  const { managerKeyPair, memberKey, peerId } = params;
  const removal: StrandStatements = {
    sql: `delete from Strand.MemberPeer
       with context Signature = null, ManagerKey = :peerManagerKey, ManagerSignature = :peerManagerSignature
       where MemberKey = :peerMemberKey and PeerId = :peerId;`,
    params: {
      peerManagerKey: managerKeyPair.publicKeyB64,
      peerManagerSignature: signStrandApproval(
        ['Strand.MemberPeer', 'manager-remove', memberKey, peerId, stampId],
        managerKeyPair.privateKeyB64,
      ),
      peerMemberKey: memberKey,
      peerId,
    },
  };
  return combineStatements(removal, revocationStatement('MemberPeer', stampId, managerKeyPair));
}

// ── Manager rotation (add / remove RBAC admins) ───────────────────────────────

/**
 * The live `(Generation, StampId)` of the `Strand.Manager` row keyed by
 * `memberKey`, or `undefined` if no such row is visible.
 *
 * `Manager`'s primary key is the single `MemberKey` column, so any where-equality
 * on it is a full-PK point lookup — unreliable on a networked strand (see
 * {@link scanMemberPeers}). An unfiltered scan + JavaScript filter instead, same
 * as {@link memberStampId}. Serves both {@link addManager} (the authorizer's
 * generation) and {@link removeManager} (the target's stamp).
 */
async function managerRow(db: Database, memberKey: string): Promise<{ generation: number; stampId: string } | undefined> {
  for await (const row of db.eval('select MemberKey, Generation, StampId from Strand.Manager')) {
    if (row.MemberKey === memberKey) {
      return { generation: Number(row.Generation), stampId: row.StampId as string };
    }
  }
  return undefined;
}

/** Parameters for {@link addManager}. */
export interface AddManagerParams {
  /**
   * An EXISTING manager's strand keypair. Its `publicKeyB64` must already be a
   * `Strand.Manager` row (the existing-manager branch of `Manager.Authorized`
   * rejects a non-manager once the founder manager exists); it signs the
   * add-tagged digest over the new manager key, generation, and fresh stamp,
   * and is bound as `context.ManagerKey`.
   */
  byManagerKeyPair: Ed25519KeyPair;
  /** The member key to promote — the new `Manager.MemberKey` row. */
  newManagerKey: string;
}

/**
 * Promote a key that is ALREADY a `Strand.Member` to `Manager` on the signature of
 * an existing manager — use {@link admitManager} to admit and promote atomically.
 *
 * The promotion branch of `Manager.Authorized` requires the authorizer to be a
 * `Manager` row of STRICTLY SMALLER `Generation` than the new row, verifying
 * `digest('Strand.Manager', 'add', new.MemberKey, new.Generation, new.StampId)`
 * against `context.ManagerKey`. So this writer reads the authorizer's generation,
 * seats the new manager at that value + 1 (the natural successor; the schema
 * enforces only the strict ordering), mints a fresh stamp, and signs the
 * add-tagged digest over all three: the generation inside the signed digest keeps
 * a captured promotion from replaying at a different generation, and the stamp
 * keeps it from re-seating a second incarnation once this one is removed.
 * `new.Generation` is an SQL INTEGER digest arg — the digest framing is
 * type-tagged, so the TS side signs over the NUMBER itself
 * (see {@link signStrandApproval}).
 *
 * The strict ordering — not this writer — is what makes a same-transaction takeover
 * impossible; the `Manager.Generation` column comment in `schemas/strand.qsql` carries
 * that argument. All this writer owes it is a generation strictly above the
 * authorizer's, inside the signed payload.
 *
 * When the authorizer has NO `Manager` row (a non-manager signer, or an open
 * strand with no managers at all), the scan finds nothing and the writer falls
 * back to generation 1 and issues the insert anyway — deliberately letting the
 * SCHEMA be the rejector (`Manager.Authorized` / `OnlyClosed`), not a
 * writer-thrown error, so enforcement is pinned where it actually lives.
 *
 * @param db - The closed strand's database (founder manager already seated).
 * @param params - The authorizing manager's keypair and the new manager key.
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If `Manager.Authorized` rejects, or if `Manager.MemberExists` rejects because
 *   `newManagerKey` holds no `Member` row (admit it first, or use
 *   {@link admitManager}); the insert rolls back.
 */
export async function addManager(
  db: Database,
  params: AddManagerParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const { byManagerKeyPair, newManagerKey } = params;
  const promotion = await managerAddStatement(db, params);
  await execStrandTransaction(db, promotion, options);
  log('Added manager %s (generation %d) by %s', newManagerKey, promotion.params.managerGeneration,
    byManagerKeyPair.publicKeyB64);
}

/**
 * The `Strand.Manager` insert behind {@link addManager}: reads the authorizer's generation,
 * seats the new manager one above it under a fresh stamp, and signs all three.
 */
async function managerAddStatement(db: Database, params: AddManagerParams): Promise<StrandStatements> {
  const { byManagerKeyPair, newManagerKey } = params;
  const authorizer = await managerRow(db, byManagerKeyPair.publicKeyB64);
  // NOTE: +1 saturates at Number.MAX_SAFE_INTEGER, where the successor compares equal
  // to its authorizer and the schema rejects. Unreachable while generations only ever
  // grow by 1 from 0, but the schema enforces ordering, not adjacency, so a manager may
  // seat a successor at any larger value; if arbitrary generations ever become writable
  // from outside this function, clamp or reject here rather than emitting a dead row.
  const generation = authorizer == null ? 1 : authorizer.generation + 1;
  const stampId = generateStrandStampId();
  return {
    sql: `insert into Strand.Manager (MemberKey, Generation, StampId)
       with context ManagerKey = :managerAuthorizerKey, Signature = :managerSignature
       values (:managerMemberKey, :managerGeneration, :managerStampId);`,
    params: {
      managerAuthorizerKey: byManagerKeyPair.publicKeyB64,
      managerSignature: signStrandApproval(
        ['Strand.Manager', 'add', newManagerKey, generation, stampId],
        byManagerKeyPair.privateKeyB64,
      ),
      managerMemberKey: newManagerKey,
      managerGeneration: generation,
      managerStampId: stampId,
    },
  };
}

/** Parameters for {@link admitManager} — the same shape as {@link AddManagerParams}. */
export type AdmitManagerParams = AddManagerParams;

/**
 * Admit a key as a `Member` AND promote it to `Manager`, atomically — the one-step
 * pair for a key that is not in the strand yet. {@link addManager} alone promotes a
 * key that is already a member.
 *
 * ONE transaction, because `Manager.MemberExists` is a deferred check reading the LIVE
 * `Member` table: the sibling `Member` insert satisfies it at the shared commit, and a
 * rejection of either half rolls BOTH rows back — never a `Member` row seated by a
 * failed promotion, nor a `Manager` row with no member behind it.
 *
 * NO new authority: both halves are signed by the SAME manager, over two distinct
 * action-tagged digests — `digest('Strand.Member', 'add', …)` for the admission and
 * `digest('Strand.Manager', 'add', …)` for the promotion — each bound to its own row's
 * fresh stamp. This composes exactly the two approvals that manager could already
 * issue separately.
 *
 * The promoting manager must be a PRE-transaction manager: the direct-admit branch of
 * `Member.Authorized` reads `committed.Manager`, so `admitManager` cannot be chained —
 * a manager seated by an `admitManager` earlier in the SAME transaction cannot admit
 * the next one. (A same-transaction promotion CHAIN rooted at a pre-existing manager
 * is fine; only the `Member` half needs the committed authorizer.)
 *
 * NOT insert-if-absent: a repeat call for a key that is already a member fails on the
 * `Member` primary key, matching {@link addMemberByManager}'s unguarded shape.
 *
 * @param db - The closed strand's database (founder manager already seated).
 * @param params - The authorizing manager's keypair and the key to admit + promote.
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If either half is rejected (`Member.Authorized`, `Manager.Authorized`, a
 *   duplicate `Member` key, …); the whole transaction rolls back, leaving neither row.
 */
export async function admitManager(
  db: Database,
  params: AdmitManagerParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const { byManagerKeyPair, newManagerKey } = params;
  const admission = memberAddByManagerStatement({ managerKeyPair: byManagerKeyPair, memberKey: newManagerKey });
  const promotion = await managerAddStatement(db, params);
  await execStrandTransaction(db, combineStatements(admission, promotion), options);
  log('Admitted + promoted manager %s by %s', newManagerKey, byManagerKeyPair.publicKeyB64);
}

/** Parameters for {@link removeManager}. */
export interface RemoveManagerParams {
  /**
   * The keypair authorizing the removal, bound as `context.ManagerKey`. For an
   * ADMIN removal this is a DIFFERENT existing manager, signing the
   * remove-tagged digest (satisfying the existing-manager branch); for a
   * SELF-resignation it is the target's OWN keypair (`publicKeyB64 ===
   * targetManagerKey`), signing the resign-tagged digest (satisfying the
   * former-manager self branch). The writer picks the tag by comparing the keys —
   * see {@link removeManager}. Either way this keypair also files the
   * accompanying tombstone, which requires it to be a PRE-transaction MEMBER
   * (`Revocation.Authorized` reads `committed.Member`) — true for every manager,
   * since managers are members.
   */
  byManagerKeyPair: Ed25519KeyPair;
  /** The `Manager.MemberKey` row to delete. */
  targetManagerKey: string;
}

/**
 * Remove a `Manager` row — either an admin removing a different manager or a
 * manager resigning itself.
 *
 * Reads the target row's live `(Generation, StampId)` first (absent → quiet
 * no-op, same restart-safe shape as {@link revokeMember}), then runs ONE
 * transaction pairing the delete with its `Strand.Revocation` tombstone
 * (`Manager.RevocationRecorded`). The two delete-side branches of
 * `Manager.Authorized` verify DIFFERENT action-tagged digests, each bound to
 * `(old.MemberKey, old.StampId)`:
 * - **Admin removal** (`byManagerKeyPair` is a different existing manager): the
 *   removal branch verifies `digest('Strand.Manager', 'remove', old.MemberKey,
 *   old.StampId)` against `A.MemberKey = context.ManagerKey`. Deliberately NO
 *   generation condition: a later-generation manager may remove an
 *   earlier-generation one (generation is lineage, not privilege), and deletes
 *   are safe once inserts are — every accepting branch requires a `Manager` row
 *   in the post-image, and the promotion branch's generation ordering keeps
 *   attacker rows out of it. The stamp binding is what makes a captured removal
 *   single-use: a re-promoted manager carries a fresh stamp the old approval
 *   does not match — closing the removal half of
 *   `bug-strand-manager-authority-antireplay` (the insert half was already
 *   closed by the generation-bearing promotion payload).
 * - **Self-resignation** (`byManagerKeyPair` IS the target): the former-manager
 *   self branch verifies `digest('Strand.Manager', 'resign', old.MemberKey,
 *   old.StampId)` against `old.MemberKey` itself. The distinct `'resign'` tag is
 *   belt-and-braces (different verifying keys); the anti-replay fix is the stamp.
 *
 * The caller selects the case purely by which keypair it passes; the only
 * branching here is the action tag, chosen by comparing the signer to the target.
 *
 * Deferred (subquery-bearing) CHECK constraints are evaluated on DELETE as well
 * as INSERT by Quereus plus the Optimystic vtab session — enforcement lives above
 * the transactor (proven on the network transactor by
 * `strand-membership-network-transactor-parity.spec.ts`), so `Manager.Authorized`
 * — deferred — IS enforced here: a signer that is neither an existing manager nor
 * the target itself is rejected at commit.
 *
 * THE SOLE MANAGER CANNOT ORDINARILY RESIGN — it SEALS instead. The `'resign'`
 * branch of `Manager.Authorized` requires at least one manager in the POST-delete
 * image, so a resignation that would empty the `Manager` table is schema-rejected;
 * emptying it deliberately is a distinct, self-signed act — {@link sealStrand} —
 * that permanently freezes admission. This writer refuses the sole-manager
 * self-resignation up front with an error naming `sealStrand`; that TS guard is UX,
 * not the trust boundary — the schema rejects a mis-counted `'resign'` approval
 * regardless. Reading the count inside a caller-joined transaction is correct: an
 * add-then-resign hand-off composed in one transaction sees 2 and passes, while
 * the already-rejected delete-then-add swap sees 1 and is refused here as well as
 * by the schema. The bootstrap branch of `Manager.Authorized` is gated to INSERTs
 * (`old.MemberKey is null`), so it does not waive the signature check on a delete
 * that drops the count toward zero: a second-to-last removal is authorized
 * exactly like any other.
 *
 * HAND-OFF ORDER: a sole manager transferring control must ADD the successor FIRST
 * and resign SECOND. A same-transaction delete-then-insert swap is rejected — the
 * bootstrap branch is gated to the founding state (at most one `Member`), and the
 * successor's insert has no other manager to authorize it once the sole manager's
 * row is gone.
 *
 * Cross-node caveat: the `'resign'`/`'seal'` branches count rows visible to THIS
 * transaction, so two nodes concurrently removing different managers can each see
 * a survivor and still converge to zero — an unintended seal. Noted in the schema
 * (the `Manager` table's seal-propagation NOTE); a cross-node floor is not
 * attempted here.
 *
 * @param db - The closed strand's database.
 * @param params - The authorizing keypair and the target manager key.
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If the signer IS the target and it is the sole manager (before writing —
 *   the operation the caller wants is {@link sealStrand}), or if `Manager.Authorized`
 *   rejects (a signer that is neither another existing manager nor the target
 *   itself, or a raw sole-manager `'resign'` whose post-image count is zero); the
 *   whole delete+tombstone transaction rolls back.
 */
export async function removeManager(
  db: Database,
  params: RemoveManagerParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const { byManagerKeyPair, targetManagerKey } = params;
  const target = await managerRow(db, targetManagerKey);
  if (target == null) {
    log('Manager %s already absent; skipping removal', targetManagerKey);
    return;
  }
  const tag = byManagerKeyPair.publicKeyB64 === targetManagerKey ? 'resign' : 'remove';
  if (tag === 'resign' && await strandTableCount(db, 'Manager') === 1) {
    throw new Error(
      'Cannot resign as the SOLE manager: an ordinary resignation never empties the '
      + 'Manager table. To permanently freeze admission instead, call sealStrand.',
    );
  }
  const signature = signStrandApproval(
    ['Strand.Manager', tag, targetManagerKey, target.stampId],
    byManagerKeyPair.privateKeyB64,
  );
  await execStrandTransaction(
    db,
    managerRemovalStatements(byManagerKeyPair, signature, targetManagerKey, target.stampId),
    options,
  );
  log('Removed manager %s by %s', targetManagerKey, byManagerKeyPair.publicKeyB64);
}

/**
 * The `Strand.Manager` delete plus its tombstone, shared by {@link removeManager} and
 * {@link sealStrand}, which differ only in the action tag `signature` was minted under.
 */
function managerRemovalStatements(
  signer: Ed25519KeyPair,
  signature: string,
  targetManagerKey: string,
  targetStampId: string,
): StrandStatements {
  const removal: StrandStatements = {
    sql: `delete from Strand.Manager
       with context ManagerKey = :managerRemoverKey, Signature = :managerRemoverSignature
       where MemberKey = :managerMemberKey;`,
    params: {
      managerRemoverKey: signer.publicKeyB64,
      managerRemoverSignature: signature,
      managerMemberKey: targetManagerKey,
    },
  };
  return combineStatements(removal, revocationStatement('Manager', targetStampId, signer));
}

// ── Sealing (the sole manager permanently freezes admission) ──────────────────

/** Parameters for {@link sealStrand}. */
export interface SealStrandParams {
  /**
   * The SOLE manager's strand keypair. Its `publicKeyB64` must be the one live
   * `Strand.Manager` row; it signs the seal-tagged digest over its own key and
   * live stamp, and files the accompanying tombstone (it is still a committed
   * member, which is what `Revocation.Authorized` checks).
   */
  managerKeyPair: Ed25519KeyPair;
}

/**
 * Seal the strand: the SOLE manager deliberately steps down, permanently freezing
 * membership.
 *
 * A sealed strand has zero `Manager` rows, and every admission path — issuing or
 * cancelling an invitation, consuming one issued BEFORE the seal
 * (`ConsumedInvite.NotSealed`), admitting a member, promoting a manager — requires
 * one, so nobody can ever be let in again. That freeze is a privacy guarantee to
 * everyone who contributed: no key holds the power to admit a party who would then
 * read the strand's whole history. Sealing is irreversible — the founding branch
 * of `Manager.Authorized` closes for good once any manager stamp is retired into
 * `Strand.Revocation`. What remains possible: members may {@link leaveStrand}
 * (floored by `MinOneMember`), manage their own `MemberPeer` rows, and file
 * `Revocation` tombstones.
 *
 * The `'seal'` branch of `Manager.Authorized` accepts a self-signed delete only
 * when the POST-image manager count is ZERO — a distinct action tag from
 * `'resign'`, so a captured resignation approval can never seal and a raw writer
 * cannot seal by accident. Like {@link removeManager}, the delete pairs with its
 * `Strand.Revocation` tombstone in one transaction.
 *
 * The TS count/identity checks below are UX guards, not the trust boundary — the
 * schema rejects a mis-tagged or mis-counted approval regardless of what this
 * writer (or any raw writer) presents.
 *
 * NOTE: a seal approval is a bearer token for its row incarnation, like every other
 * self-signed approval here — but the `'seal'` branch's post-image count of 0 is
 * satisfied for EVERY row deleted in the same transaction, so N managers each
 * presenting a valid `'seal'` approval seal jointly (pinned as an accepted case in
 * `strand-seal.spec.ts`). Unreachable today: this writer mints a seal signature only
 * while its caller is the SOLE manager, and spends it immediately, so a second
 * manager never has one to combine. If seal-approval MINTING is ever split from
 * spending — offline signing, a two-phase seal, a queued approval — one manager
 * holding another's unspent seal approval could freeze the strand irreversibly
 * without its current consent; re-gate here (or narrow the schema branch) then.
 *
 * @param db - The closed strand's database.
 * @param params - The sole manager's own keypair.
 * @param options - Whether to join an already-open transaction (see {@link StrandWriteOptions}).
 * @throws If more than one manager exists (the caller wants {@link removeManager}),
 *   or the supplied keypair holds no `Manager` row while one exists, or the strand
 *   holds no `Manager` row and has never retired one (not founded yet — see
 *   {@link isStrandSealed}), or any schema constraint rejects; the whole
 *   delete+tombstone transaction rolls back. A strand that is ALREADY sealed logs
 *   and returns quietly (restart-safe, matching {@link bootstrapFounderMembership}
 *   and {@link removeManager}'s absent-row no-op).
 */
export async function sealStrand(
  db: Database,
  params: SealStrandParams,
  options?: StrandWriteOptions,
): Promise<void> {
  const { managerKeyPair } = params;
  const managerCount = await strandTableCount(db, 'Manager');
  if (managerCount === 0) {
    // Zero managers is NOT by itself a seal — a closed strand between its Header
    // and Manager founding inserts looks identical. The retired `Manager` stamp is
    // what separates "frozen forever" from "still foundable"; returning quietly on
    // the latter would report a seal that never happened.
    if (await strandHasManagerRevocation(db)) {
      log('Strand already sealed (no Manager rows, manager stamp retired); skipping seal');
      return;
    }
    throw new Error(
      'Cannot seal: the strand holds no Manager row and has never retired one — it is '
      + 'not founded yet, not sealed. Bootstrap the founding manager first.',
    );
  }
  if (managerCount > 1) {
    throw new Error(
      `Cannot seal: ${managerCount} managers exist and sealing is the SOLE manager's act. `
      + 'The other managers must step down first (removeManager).',
    );
  }
  const self = await managerRow(db, managerKeyPair.publicKeyB64);
  if (self == null) {
    throw new Error('Cannot seal: the supplied keypair does not hold the sole Manager row.');
  }
  const signature = signStrandApproval(
    ['Strand.Manager', 'seal', managerKeyPair.publicKeyB64, self.stampId],
    managerKeyPair.privateKeyB64,
  );
  await execStrandTransaction(
    db,
    managerRemovalStatements(managerKeyPair, signature, managerKeyPair.publicKeyB64, self.stampId),
    options,
  );
  log('Sealed strand: sole manager %s stepped down', managerKeyPair.publicKeyB64);
}

/**
 * The sApp id the strand's singleton `Strand.Header` names, or `undefined` when no
 * Header row is held yet. A storage replica reads it to learn which app the strand it
 * hosts belongs to (`CadreNode.getSAppId`).
 */
export async function readStrandHeaderSAppId(db: Database): Promise<string | undefined> {
  for await (const row of db.eval('select sAppId from Strand.Header')) {
    return typeof row.sAppId === 'string' ? row.sAppId : undefined;
  }
  return undefined;
}

/**
 * Whether the strand is `Type = 'c'` (closed). Reads the singleton `Header` via
 * the same `db.eval` scan idiom as {@link strandTableCount}; a strand with no
 * `Header` row yet reports `false`.
 */
async function strandIsClosed(db: Database): Promise<boolean> {
  for await (const row of db.eval('select Type from Strand.Header')) {
    return row.Type === 'c';
  }
  return false;
}

/**
 * Whether the strand is sealed: a CLOSED strand that holds no `Manager` rows AND
 * has retired at least one `Manager` stamp into `Strand.Revocation`.
 *
 * All three conjuncts are load-bearing:
 * - `Header.Type` — an OPEN strand never holds `Manager` rows at all
 *   (`Manager.OnlyClosed`), so a bare manager-count test would report every open
 *   strand as sealed.
 * - the manager count — sealing IS the empty `Manager` table.
 * - the retired `Manager` stamp — "sealed" means admission is frozen FOREVER, and
 *   what makes it permanent is the founding branch of `Manager.Authorized`
 *   refusing to re-seat a generation-0 manager once any `Manager` stamp has been
 *   retired. Without this conjunct a closed strand that is merely NOT FOUNDED YET
 *   reads as sealed: {@link bootstrapFounderMembership} commits `Header`,
 *   `Member` and `Manager` as three sequential statements, so the window between
 *   the first and the last is exactly "closed, zero managers, still foundable".
 *
 * Reads locally visible rows — a node that has not yet converged on the seal
 * still reports `false` (the schema's seal-propagation NOTE).
 *
 * @param db - The strand's database.
 * @returns `true` iff the strand is closed, holds zero `Manager` rows, and has
 *   permanently closed its founding branch.
 */
export async function isStrandSealed(db: Database): Promise<boolean> {
  return await strandIsClosed(db)
    && await strandTableCount(db, 'Manager') === 0
    && await strandHasManagerRevocation(db);
}
