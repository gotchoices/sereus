import { Parser } from '@quereus/quereus';

/**
 * The version of the declared control schema, carried in the schema text as the
 * {@link CONTROL_SCHEMA_VERSION_TAG} tag on the `OwnerKey` table. A warm start compares
 * it with the version the store records before applying anything, and the apply then
 * migrates the store to this version and records it (`control-schema-version.ts`).
 *
 * When it changes, what a new version may change, and the fixture each version keeps:
 * docs/cadre/control-schema.md → "Schema versions and migrations", enforced by
 * `control-schema-versions.spec.ts`.
 */
export const CONTROL_SCHEMA_VERSION = 8;

/**
 * The first control schema version whose fixture is kept, and the oldest a store can be
 * migrated from. A store that records a version below it (written by 1.16.0 and earlier,
 * which recorded none) is refused with reason `before-migrations`; docs/cadre/control-schema.md
 * says why it is not migrated.
 */
export const CONTROL_SCHEMA_BASELINE_VERSION = 3;

/**
 * Tables a version after {@link CONTROL_SCHEMA_BASELINE_VERSION} added. A party founded before such a
 * version was given no empty collection for the table, and nothing says which parties those are, so
 * the collection cannot be expected of any party (`ControlDatabase.genesisCollectionIds`).
 */
export const CONTROL_TABLES_ADDED_SINCE_BASELINE: readonly string[] = [
  'CadreControl.PendingStrandPartyKey', 'CadreControl.StrandPeer', 'CadreControl.Extension'
];

/** The `OwnerKey` table tag that records {@link CONTROL_SCHEMA_VERSION} in the schema and in every store. */
export const CONTROL_SCHEMA_VERSION_TAG = 'sereus.controlSchemaVersion';

/**
 * The `declare schema CadreControl { … }` statement, with its header comment.
 *
 * Together with {@link APPLY_CONTROL_SCHEMA} this is the authoritative runtime copy of
 * the CadreControl authorization schema ({@link CONTROL_SCHEMA}). It is duplicated from
 * `schemas/control.qsql` so that React Native and other filesystem-less environments
 * get the schema without a runtime file read. Held apart from the apply because
 * `ControlDatabase.loadSchema` declares, checks the pending changes, and only then
 * applies.
 *
 * The two copies MUST stay identical — `control-schema-drift.spec.ts` fails the
 * build if they drift. Any edit here must be mirrored in `schemas/control.qsql`
 * and vice versa.
 */
export const CONTROL_SCHEMA_DECLARATION = `-- A Sereus party's cadre (its nodes) and their participation in strands (networks).
--
-- Every write is authorized by a check: an owner signs an action-tagged digest of the row
-- (cadre-core control-authorization.ts), or a peer signs its own record. Each digest leads
-- with a 'CadreControl.<Table>' domain tag, an action tag and party_id(), the party this
-- machine is configured for (a zero-argument function ControlDatabase registers on its own
-- engine, never read from a context value or a replicated table), so an approval verifies
-- only against the one rule, in the one party, it was minted for: two parties that share
-- an owner key never accept each other's approvals. FormationUsage is the exception, its
-- two digests scoped by the invitation token instead (FormationUsage.Authorized).
--
-- Rows of the guarded tables (OwnerKey, ValidationKey, Strand, StrandPartyKey,
-- PendingStrandPartyKey, JoinedStrand, JoinRequest, CadrePeer, DeviceToken, Extension,
-- CadreInvite, OwnerGrant) carry a one-off StampId bound into their add and remove digests.
-- \`unique\` holds over live rows only, so a delete retires
-- the stamp into Revocation in the same transaction (RevocationRecorded) and an insert refuses
-- a retired stamp (NotRevoked): the never-expiring add approval cannot re-seat a removed row.
-- A legitimate re-add mints a fresh stamp and a fresh signature. CadreInvite and OwnerGrant
-- are the two guarded tables that are never deleted: a tombstone there withdraws the
-- invitation or grant while the row stays, because the rows it admitted prove themselves
-- through it.
--
-- \`insert or replace\` removes every stored row that shares a unique key with the new one and
-- runs only the insert checks, so the update and delete rules below never see that removal.
-- Each table therefore leads with NoReplace, which refuses an insert whose primary key or any
-- \`unique\` column matches a committed row; a table that gains a unique column names it there.
-- It has two forms:
--   * Where a delete files a tombstone, a committed row whose own stamp is retired does not
--     count. \`committed.<Table>\` still shows a row deleted earlier in the same transaction, and
--     ControlDatabase re-seats a key by deleting its row, filing the tombstone and inserting
--     the key again in one transaction (revouchOwnerKey, swapStrandPartyKeys, rewritePendingJoin).
--   * Everywhere else no stored row may be superseded. CadreInvite and OwnerGrant are here
--     although they carry stamps: a tombstone there leaves the row in place, so the exemption
--     would let a withdrawn invitation be replaced.
-- Revocation has none: its Authorized check reads the table's own live rows, and the engine
-- refuses \`or replace\` on a table with such an insert check. A plain insert of a stored key is
-- still refused by the unique key itself, before these deferred checks run.
-- NOTE: a \`unique\` column has no index a query can seek, so on a table that has one the rule
-- reads every committed row per insert, however it is written. If such a table reaches
-- thousands of rows, declare an index on the column.
--
-- A check whose expression evaluates to null passes (SQL three-valued logic), so every
-- comparison over a nullable column that is meant to pin a value is written null-safe
-- (\`coalesce(col, '')\` or an explicit \`is null\`); a bare \`new.Col = context.X\` over a null
-- column would pass with nothing pinned.
--
-- A check with a subquery defers to commit, so a sibling row written in the same transaction
-- is visible to it; \`committed.<Table>\` reads the pre-transaction snapshot instead. Every
-- check reads the rows this node holds: a node that has not converged on a Revocation row
-- still accepts the replayed add, and the resurrected row then coexists with its tombstone.
-- ControlDatabase drops retired stamps on the reads that matter (queryCadrePeers,
-- queryPendingJoins, getOwnerKeys), and every owner lookup in the checks below drops them
-- too (the \`not exists ... Revocation\` conjunct beside each OwnerKey read, reading live
-- Revocation so a tombstone filed in the same transaction counts), so a removal is
-- effective at the writer as soon as its tombstone arrives, whether or not the row's delete
-- has. Only the founding count in OwnerKey.Authorized stays raw.
declare schema CadreControl {
    -- A key that can authorize control changes. A row is seated one of three ways, told apart
    -- by the vouch columns: the founding row (all three null), an owner-signed add (VouchOwner
    -- and VouchSig pinned to the insert context, VouchUsage null), or an owner grant redeemed
    -- by consent (VouchOwner = the grant's IssuerKey, VouchSig null, VouchUsage = the
    -- OwnerGrantUsage row that seated it). A machine invitation (CadreInvite) admits a machine
    -- and never seats a row here: a machine's identity key is never an owner key. A reader
    -- judges the stored proof against its node-local anchor, never against this replicated
    -- table.
    table OwnerKey (
        Key text primary key,
        Label text null,                -- the user's name for the key ("phone", "paper backup"); bound into the
                                        -- signed add, so a relayed approval cannot seat the key under another name
        StampId text unique,
        VouchOwner text null,
        VouchSig text null,
        VouchUsage text null,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.OwnerKey C
                where (C.Key = new.Key or C.StampId = new.StampId)
                    and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = C.StampId and R.RowKey = C.Key))
        ),
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = new.StampId)
        ),
        -- Never empty: the add digest binds coalesce(Label, ''), so an empty label would sign as none.
        constraint LabelLength check (
            Label is null or length(Label) between 1 and 64
        ),
        -- The tombstone must name the removed row, not just its stamp (Revocation.RowKey).
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = old.StampId and R.RowKey = old.Key)
        ),
        -- Every other table's checks require an owner, so an empty table is a permanent denial of
        -- the party's control plane. Counted post-delete, on this node's rows only, so it cannot see
        -- a removal another machine is committing: ControlDatabase.deleteOwnerKey claims a removal
        -- number in Revocation, which makes two concurrent removals conflict. Two partitioned nodes
        -- removing different owners can still converge to zero.
        constraint MinOneOwner check on delete (
            (select count(1) from OwnerKey) >= 1
        ),
        -- Rotation is add-then-remove. An update branch would let the sole owner be re-pointed at
        -- another key under a post-image count of one.
        constraint NoUpdate check on update (false),
        -- The authorizer is read from the pre-transaction snapshot: the check defers to commit, by
        -- which point the inserted row (and any sibling) is live, so a plain OwnerKey read would let
        -- a row authorize itself or two strangers seat each other. The founding transaction, whose
        -- pre-transaction owner set is empty, needs no authorization; gating on the pre-transaction
        -- count keeps a same-transaction swap of the sole owner off that branch. That count is
        -- deliberately raw, the one owner read here that ignores Revocation: a machine holding only
        -- a retired owner row must still be refused a second genesis, or a removed device could
        -- re-found the party on its own copy. A retired owner stamp closes the branch as well: a
        -- removal deletes the row, so a party left with no owner would otherwise take an unsigned
        -- founding row from any member machine. An owner cannot sign its own removal.
        -- The consent branch seats an owner with no signature at all: an OwnerGrantUsage row
        -- written in the same transaction names this exact row (Key and stamp), and the grant
        -- it redeemed was issued by the stored VouchOwner and carries the row's label (the
        -- issuer's choice, bound into the grant's signature). The grant is read from its
        -- committed table, so it cannot be seated and redeemed in one transaction; the usage
        -- row carries the liveness conditions.
        constraint Authorized check on insert, delete (
            (old.Key is null and (select count(1) from committed.OwnerKey) = 0
                and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey')
                and new.VouchOwner is null and new.VouchSig is null and new.VouchUsage is null)
                or (old.Key is null and exists (select 1 from committed.OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.OwnerKey', 'add', party_id(), new.Key, coalesce(new.Label, ''), new.StampId), context.Signature, A.Key, 'ed25519'))
                    and coalesce(new.VouchOwner, '') = context.OwnerKey
                    and coalesce(new.VouchSig, '') = context.Signature
                    and new.VouchUsage is null)
                or (old.Key is null and new.VouchSig is null and new.VouchUsage is not null
                    and exists (
                        select 1 from OwnerGrantUsage U
                            where U.UsageStampId = new.VouchUsage
                                and U.SeatedKey = new.Key
                                and U.SeatedStampId = new.StampId
                                and exists (select 1 from committed.OwnerGrant G
                                    where G.Key = U.GrantKey and G.IssuerKey = new.VouchOwner
                                        and coalesce(G.Label, '') = coalesce(new.Label, ''))
                    ))
                or (new.Key is null and exists (select 1 from committed.OwnerKey A where A.Key = context.OwnerKey and A.Key <> old.Key and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.OwnerKey', 'remove', party_id(), old.Key, old.StampId), context.Signature, A.Key, 'ed25519')))
        )
    -- The tag is the version of this whole schema (cadre-core CONTROL_SCHEMA_VERSION): every edit
    -- to the schema bumps it, and a warm start reads the store's copy before applying anything.
    ) with tags ("${CONTROL_SCHEMA_VERSION_TAG}" = ${CONTROL_SCHEMA_VERSION}) with context (OwnerKey text null, Signature text null);

    -- A key that can validate a strand formation disclosure (FormationUsage.Authorized).
    table ValidationKey (
        Key text primary key,
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.ValidationKey C
                where (C.Key = new.Key or C.StampId = new.StampId)
                    and not exists (select 1 from Revocation R where R.TableName = 'ValidationKey' and R.StampId = C.StampId and R.RowKey = C.Key))
        ),
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'ValidationKey' and R.StampId = new.StampId)
        ),
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'ValidationKey' and R.StampId = old.StampId and R.RowKey = old.Key)
        ),
        constraint NoUpdate check on update (false),
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.ValidationKey', 'add', party_id(), new.Key, new.StampId), context.Signature, A.Key, 'ed25519'))
        ),
        -- Owner-signed over the stored row, or a reap: a committed tombstone naming this exact row
        -- incarnation lets a node that was offline at removal time delete the stale row unsigned
        -- (ControlDatabase.reapRevokedRow). committed.*, so a tombstone filed in this transaction
        -- cannot stand in for the signature; the stamp clause, so a tombstone of an earlier
        -- incarnation cannot remove the current one.
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.ValidationKey', 'remove', party_id(), old.Key, old.StampId), context.Signature, A.Key, 'ed25519'))
                or exists (select 1 from committed.Revocation R where R.TableName = 'ValidationKey' and R.RowKey = old.Key and R.StampId = old.StampId)
        )
    ) with context (OwnerKey text, Signature text);

    -- A network of members sharing an sApp database, each contributing its cadre's peers. This
    -- party's own strands; a strand joined from another party is a JoinedStrand row.
    table Strand (
        Id text primary key,                -- UUID
        MemberPrivateKey text null unique,  -- the strand's shared read secret; closed strands only
        Type text,                          -- 'o' open | 'c' closed: open gates writes in the sApp, only closed gates reads
        FounderOwnerKey text null,          -- the owner key that signed the insert; null on a consent-seated strand,
                                            -- whose insert carries no signature. Provenance, not content (strandRowMismatches).
        FounderPeerId text null,            -- peer id of the machine that runs the founder bootstrap (cadre-node.ts
                                            -- launchStrand), bound into the signed add; null on a consent-seated strand.
                                            -- Not pinned to a CadrePeer row: a solo founder publishes before its own
                                            -- row exists, and only an owner can name it. Provenance, as FounderOwnerKey.
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.Strand C
                where (C.Id = new.Id or C.StampId = new.StampId or C.MemberPrivateKey = new.MemberPrivateKey)
                    and not exists (select 1 from Revocation R where R.TableName = 'Strand' and R.StampId = C.StampId and R.RowKey = C.Id))
        ),
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'Strand' and R.StampId = new.StampId)
        ),
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'Strand' and R.StampId = old.StampId and R.RowKey = old.Id)
        ),
        -- The consent branch below carries no signature, so an update rule would let anyone rewrite
        -- a consent-seated strand.
        constraint NoUpdate check on update (false),
        -- Owner-signed, with FounderOwnerKey pinned to the verified signer and FounderPeerId bound
        -- into the signature; or consent-seated by a FormationUsage row naming this exact row (id
        -- and stamp), written in the same transaction (ControlDatabase.redeemInvitation). Binding
        -- the stamp is what makes a removal stick:
        -- the usage row outlives the strand, and keyed on the id alone it would re-authorize an
        -- unsigned re-seat under a fresh stamp. The consent branch is narrow, each clause closing
        -- one door:
        --   * open and keyless: a closed strand with a caller-chosen read secret has no legitimate
        --     producer;
        --   * through an unbound invite only: a bound invite's host strand is owner-provisioned,
        --     and consent-seating its id would downgrade the real row on a node it has not reached;
        --   * no usage row under another stamp, and no tombstone for the id: an id is consent-seated
        --     once, ever, and never after any removal. Re-joining a removed id is owner-signed.
        -- A standalone tombstone (no accompanying delete, Revocation.Authorized) lets an owner
        -- foreclose consent-seating of an id that never existed: owner-only, and ids are random.
        constraint AuthorizedInsert check on insert (
            (exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.Strand', 'add', party_id(), new.Id, new.Type, coalesce(new.MemberPrivateKey, ''), new.FounderPeerId, new.StampId), context.Signature, A.Key, 'ed25519'))
                and new.FounderOwnerKey = context.OwnerKey
                and new.FounderPeerId is not null)
                or (
                    new.Type = 'o'
                    and new.MemberPrivateKey is null
                    and new.FounderOwnerKey is null
                    and new.FounderPeerId is null
                    and exists (
                        select 1 from FormationUsage FU
                            where FU.StrandId = new.Id
                                and FU.StrandStampId = new.StampId
                                and exists (select 1 from FormationInvite FI where FI.Token = FU.Token and FI.StrandId is null)
                    )
                    and not exists (
                        select 1 from FormationUsage FU2
                            where FU2.StrandId = new.Id and FU2.StrandStampId <> new.StampId
                    )
                    and not exists (
                        select 1 from Revocation R
                            where R.TableName = 'Strand' and R.RowKey = new.Id
                    )
                )
        ),
        -- No consent branch (an invitation forms a strand, never destroys one) and no reap branch:
        -- MemberPrivateKey is stored nowhere else, so this delete is unrecoverable
        -- (tickets/backlog/debt-strand-tombstone-reap.md owns any change).
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.Strand', 'remove', party_id(), old.Id, old.StampId), context.Signature, A.Key, 'ed25519'))
        ),
        -- An open strand has no membership gate, so no member key.
        constraint MemberKeyClosedOnly check (
            new.MemberPrivateKey is null or new.Type = 'c'
        )
    ) with context (OwnerKey text, Signature text);

    -- This party's own membership identity for one strand: the private key whose public half
    -- seats its Strand.Member / Strand.Manager rows. Separate from Strand.MemberPrivateKey, which
    -- every joining party receives and so could forge (gotchoices/sereus#4). A side table because
    -- a joiner holds no Strand row. Replicated in plaintext to every machine the party owns
    -- (docs/strands/keys.md → "Closed-strand member key handling") but never put on the formation wire.
    table StrandPartyKey (
        Id text primary key,        -- the strand id
        PrivateKey text,            -- ed25519, base64 protobuf, as Strand.MemberPrivateKey (cadre-core strandMemberKeyPair)
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.StrandPartyKey C
                where (C.Id = new.Id or C.StampId = new.StampId)
                    and not exists (select 1 from Revocation R where R.TableName = 'StrandPartyKey' and R.StampId = C.StampId and R.RowKey = C.Id))
        ),
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'StrandPartyKey' and R.StampId = new.StampId)
        ),
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'StrandPartyKey' and R.StampId = old.StampId and R.RowKey = old.Id)
        ),
        constraint NoUpdate check on update (false),
        -- Binding PrivateKey means a captured approval can only reproduce the key it approved.
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.StrandPartyKey', 'add', party_id(), new.Id, new.PrivateKey, new.StampId), context.Signature, A.Key, 'ed25519'))
        ),
        -- No reap branch: the key is stored nowhere else (as Strand.AuthorizedDelete).
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.StrandPartyKey', 'remove', party_id(), old.Id, old.StampId), context.Signature, A.Key, 'ed25519'))
        )
    ) with context (OwnerKey text, Signature text);

    -- The key this party's membership in one closed strand is moving to, while the move is under
    -- way. It is written before the strand is touched and swapped into StrandPartyKey only after
    -- the strand-side work is done: seating a fresh key and crashing before the control row changes
    -- would leave a manager seat nobody holds, and changing the control row first would delete the
    -- only copy of the old key, which the seating needs. A table of its own because StrandPartyKey
    -- is keyed on the strand id alone and NoUpdate. Guarded as StrandPartyKey is, with no reap
    -- branch for the same reason: the key is stored nowhere else.
    -- NOTE: unlike a tombstone (Revocation.ReissuedAt), a pending row committed while the remover
    -- was alone has no re-issue path, so a remover that removes alone and is lost before its
    -- rotations finish loses the rows with it. If that ever matters, give this table that idiom.
    table PendingStrandPartyKey (
        Id text primary key,        -- the strand id
        PublicKey text,             -- the key being moved to, public half (base64url): the Strand.Member.Key it is seated as.
                                    -- In the clear so a second removal lists it in Superseded without opening the row.
        SealedKey text,             -- its private half (StrandPartyKey.PrivateKey encoding), sealed to the identity keys of the
                                    -- machines that remain (sealed-party-key.ts): the row is written in the removed machine's last
                                    -- control transaction and reaches it, so what it carries must open only for the others.
        Superseded text null,       -- comma-joined public keys (base64url) of earlier pending keys this row replaced.
                                    -- A second removal replaces the row because the old key may have reached the
                                    -- machine it removes, and a seat that key already holds must then be revoked.
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.PendingStrandPartyKey C
                where (C.Id = new.Id or C.StampId = new.StampId)
                    and not exists (select 1 from Revocation R where R.TableName = 'PendingStrandPartyKey' and R.StampId = C.StampId and R.RowKey = C.Id))
        ),
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'PendingStrandPartyKey' and R.StampId = new.StampId)
        ),
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'PendingStrandPartyKey' and R.StampId = old.StampId and R.RowKey = old.Id)
        ),
        constraint NoUpdate check on update (false),
        -- Binding Superseded as well as the key: a captured approval cannot drop a key from the list.
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.PendingStrandPartyKey', 'add', party_id(), new.Id, new.PublicKey, new.SealedKey, coalesce(new.Superseded, ''), new.StampId), context.Signature, A.Key, 'ed25519'))
        ),
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.PendingStrandPartyKey', 'remove', party_id(), old.Id, old.StampId), context.Signature, A.Key, 'ed25519'))
        )
    ) with context (OwnerKey text, Signature text);

    -- A strand this party joined from another party, whose control database holds the Strand
    -- row. Every machine of the party reads it, so a replica host keeps a copy and the party's
    -- other machines can attach. A separate table because every reader of Strand takes it to
    -- mean this party's own strand. MemberPrivateKey is held by the founding party and every
    -- member, so a removed row is recoverable by re-forming, which is why this table has a reap
    -- branch (unlike Strand and StrandPartyKey).
    table JoinedStrand (
        Id text primary key,            -- the founder's Strand.Id
        Type text,                      -- 'o' | 'c', as Strand.Type
        MemberPrivateKey text null,     -- the closed strand's shared read secret
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.JoinedStrand C
                where (C.Id = new.Id or C.StampId = new.StampId)
                    and not exists (select 1 from Revocation R where R.TableName = 'JoinedStrand' and R.StampId = C.StampId and R.RowKey = C.Id))
        ),
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'JoinedStrand' and R.StampId = new.StampId)
        ),
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'JoinedStrand' and R.StampId = old.StampId and R.RowKey = old.Id)
        ),
        constraint NoUpdate check on update (false),
        -- Readers cast Type (ControlDatabase.queryJoinedStrands).
        constraint KnownType check (new.Type = 'o' or new.Type = 'c'),
        constraint MemberKeyClosedOnly check (new.MemberPrivateKey is null or new.Type = 'c'),
        -- Owner-signed only: every always-on machine of the party downloads the strands named
        -- here, so a machine that is not an owner keeps its joins machine-local.
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.JoinedStrand', 'add', party_id(), new.Id, new.Type, coalesce(new.MemberPrivateKey, ''), new.StampId), context.Signature, A.Key, 'ed25519'))
        ),
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.JoinedStrand', 'remove', party_id(), old.Id, old.StampId), context.Signature, A.Key, 'ed25519'))
                or exists (select 1 from committed.Revocation R where R.TableName = 'JoinedStrand' and R.RowKey = old.Id and R.StampId = old.StampId)
        )
    ) with context (OwnerKey text, Signature text);

    -- A join this party asked for by redeeming another party's invitation, kept party-wide so
    -- the request outlives the device that asked and any owner machine can carry it on
    -- (docs/strands/pending-join.md). The row is the request alone
    -- and never changes; its outcome is a JoinSuccess or JoinFailure row keyed by this row's
    -- stamp, so asking again (a fresh stamp) starts clean and a dismissal's tombstone retires
    -- the outcome with the request. Invitation is a bearer credential, replicated in plaintext
    -- to every machine the party owns, under the same accepted risk as JoinedStrand.
    -- Owner-signed only; whether a machine that is not an owner may write here is
    -- tickets/blocked/decide-non-owner-machine-completes-a-pending-join.md.
    -- The three tables reference only tables declared before them, so an apply that fails
    -- midway can drop them in reverse order. The two rules that would close a cycle are the
    -- writer's (ControlDatabase): a request's delete takes its outcome row with it, and a join
    -- recorded over a failure deletes the failure. An outcome row left behind is unreadable,
    -- since readers start from the request.
    table JoinRequest (
        Id text primary key,            -- base64url sha256 of the invitation token (cadre-core pendingJoinId),
                                        -- so the token never reaches Revocation
        Invitation text,                -- CadreNode.encodeInvitation
        Disclosure text,                -- canonicalJson of the disclosure the requester gave
        RequestedAt integer,            -- epoch ms
        ExpiresAt integer,              -- epoch ms; no attempt starts at or after it
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.JoinRequest C
                where (C.Id = new.Id or C.StampId = new.StampId)
                    and not exists (select 1 from Revocation R where R.TableName = 'JoinRequest' and R.StampId = C.StampId and R.RowKey = C.Id))
        ),
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'JoinRequest' and R.StampId = new.StampId)
        ),
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'JoinRequest' and R.StampId = old.StampId and R.RowKey = old.Id)
        ),
        constraint NoUpdate check on update (false),
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(
                digest('CadreControl.JoinRequest', 'add', party_id(), new.Id, new.Invitation, new.Disclosure, cast(new.RequestedAt as text), cast(new.ExpiresAt as text), new.StampId),
                context.Signature, A.Key, 'ed25519'))
        ),
        -- Reapable: the inviting party and the user hold the invitation too.
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.JoinRequest', 'remove', party_id(), old.Id, old.StampId), context.Signature, A.Key, 'ed25519'))
                or exists (select 1 from committed.Revocation R where R.TableName = 'JoinRequest' and R.RowKey = old.Id and R.StampId = old.StampId)
        )
    ) with context (OwnerKey text null, Signature text null);

    -- The outcome of a JoinRequest that joined: the strand the formation returned and, for a
    -- closed strand, the single-use membership invitation it delivered. Keyed by the request's
    -- stamp, so it names one request incarnation and a replayed approval can only re-seat the
    -- row it approved, against the request it approved. A join is final: it may be recorded
    -- over a failure (whose row the writer deletes with it), and nothing is recorded over it.
    table JoinSuccess (
        RequestStampId text primary key,
        RecordedAt integer,             -- epoch ms
        StrandId text,
        MembershipInvite text null,     -- JSON {inviteKey, invitePrivateKey}, the StrandMembershipInvite; closed strands only
        constraint NoReplace check on insert (
            not exists (select 1 from committed.JoinSuccess C where C.RequestStampId = new.RequestStampId)
        ),
        constraint RequestExists check on insert (
            exists (select 1 from JoinRequest R where R.StampId = new.RequestStampId)
        ),
        constraint NoUpdate check on update (false),
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(
                digest('CadreControl.JoinSuccess', 'add', party_id(), new.RequestStampId, cast(new.RecordedAt as text), new.StrandId, coalesce(new.MembershipInvite, '')),
                context.Signature, A.Key, 'ed25519'))
        ),
        -- Removed only with its request: the tombstone retiring the request's stamp (owner-signed,
        -- or already committed for a reap) authorizes this delete.
        constraint AuthorizedDelete check on delete (
            exists (select 1 from Revocation R where R.TableName = 'JoinRequest' and R.StampId = old.RequestStampId)
        )
    ) with context (OwnerKey text null, Signature text null);

    -- The outcome of a JoinRequest that failed for good. Keyed as JoinSuccess is.
    table JoinFailure (
        RequestStampId text primary key,
        RecordedAt integer,             -- epoch ms
        Code text,                      -- a FormationRejectionCode, 'expired' or 'local'
        Reason text,                    -- human-readable
        constraint NoReplace check on insert (
            not exists (select 1 from committed.JoinFailure C where C.RequestStampId = new.RequestStampId)
        ),
        constraint RequestExists check on insert (
            exists (select 1 from JoinRequest R where R.StampId = new.RequestStampId)
        ),
        -- A join is final: nothing records a failure over it.
        constraint NotJoined check on insert (
            not exists (select 1 from JoinSuccess S where S.RequestStampId = new.RequestStampId)
        ),
        constraint NoUpdate check on update (false),
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(
                digest('CadreControl.JoinFailure', 'add', party_id(), new.RequestStampId, cast(new.RecordedAt as text), new.Code, new.Reason),
                context.Signature, A.Key, 'ed25519'))
        ),
        -- Removed with its request (JoinSuccess.AuthorizedDelete), or superseded by a join
        -- recorded in the same transaction.
        constraint AuthorizedDelete check on delete (
            exists (select 1 from Revocation R where R.TableName = 'JoinRequest' and R.StampId = old.RequestStampId)
                or exists (select 1 from JoinSuccess S where S.RequestStampId = old.RequestStampId)
        )
    ) with context (OwnerKey text null, Signature text null);

    -- A node of the cadre, carrying its self-published, freshness-stamped, self-signed address
    -- record (cadre-core PeerAddressRecord): a resolver re-verifies Sig against PublicKey,
    -- checks UpdatedAt and trust, then dials Multiaddr.
    table CadrePeer (
        PeerId text primary key,
        PublicKey text null,            -- ed25519 (base64url) behind PeerId; null if not ed25519
        Multiaddr text,                 -- comma-joined current addrs (relayed first, WebRTC last)
        UpdatedAt int null,             -- epoch ms; strictly increases per self-update
        Sig text null,                  -- self-signature over the 'publish' digest; null until self-published
        StampId text unique,
        VouchOwner text null,           -- the owner key that vouched this membership (== insert context.OwnerKey), or
                                        -- the issuer of the invitation that admitted it (CadreInvite.IssuerKey)
        VouchSig text null,             -- that owner's 'vouch' signature (== insert context.Signature); null on an
                                        -- invitation-admitted row. A reader checks VouchOwner against its node-local
                                        -- trusted-owner anchor, not against this replicated table, which a self-owner
                                        -- can pollute.
        VouchUsage text null,           -- the CadreInviteUsage.UsageStampId that admitted this row; null on an
                                        -- owner-vouched row. A row carries exactly one proof: a signature or a usage.
        Profile text null,              -- whether the machine is always on: 'storage' yes, 'transaction' no; null until
                                        -- it self-publishes. The two codes are a stored form only (cadre-core
                                        -- node-class.ts), kept because a column rename cannot be migrated and a party's
                                        -- machines update one at a time, so an older build would refuse a new value
                                        -- replicated from an updated sibling (docs/cadre/control-schema.md -> "Schema
                                        -- versions and migrations"). Self-declared and covered by Sig. No insert rule
                                        -- constrains it: an owner could only mislabel a machine it already has full
                                        -- authority over, and that machine's next self-publish corrects it.
        constraint NoReplace check on insert (
            not exists (select 1 from committed.CadrePeer C
                where (C.PeerId = new.PeerId or C.StampId = new.StampId)
                    and not exists (select 1 from Revocation R where R.TableName = 'CadrePeer' and R.StampId = C.StampId and R.RowKey = C.PeerId))
        ),
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'CadrePeer' and R.StampId = new.StampId)
        ),
        constraint KnownProfile check (new.Profile is null or new.Profile in ('transaction', 'storage')),
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'CadrePeer' and R.StampId = old.StampId and R.RowKey = old.PeerId)
        ),
        -- The owner vouches membership and the PublicKey<->PeerId binding (cadre-core derives
        -- PublicKey from PeerId) over (PeerId, StampId); the stored voucher must be the pair
        -- verified here. The same 'vouch' digest serves the owner branch of AuthorizedUpdate:
        -- both mean "this owner vouches this membership row".
        -- Or admitted by consent: a CadreInviteUsage row written in the same transaction names
        -- this exact row incarnation (PeerId, StampId and PublicKey), and the invitation it
        -- redeemed, read from committed.CadreInvite, was issued by the stored VouchOwner. The
        -- usage row carries the liveness conditions (unexpired, not withdrawn, uses left,
        -- issuer still an owner); this branch only requires that it exists. A reader verifies
        -- the chain row -> usage -> invitation against its anchor (cadre-core
        -- verifyInvitationAdmission), so the invitation row must outlive the rows it admitted.
        -- A removed device may redeem a still-live invitation again and come back: keeping a
        -- device out is removing its row AND withdrawing the invitation.
        constraint AuthorizedInsert check on insert (
            (
                exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.CadrePeer', 'vouch', party_id(), new.PeerId, new.StampId), context.Signature, A.Key, 'ed25519'))
                and coalesce(new.VouchOwner, '') = context.OwnerKey
                and coalesce(new.VouchSig, '') = context.Signature
                and new.VouchUsage is null
            )
                or (
                    new.VouchSig is null
                    and new.VouchOwner is not null
                    and new.VouchUsage is not null
                    and exists (
                        select 1 from CadreInviteUsage U
                            where U.UsageStampId = new.VouchUsage
                                and U.PeerId = new.PeerId
                                and U.PeerStampId = new.StampId
                                and U.PeerKey = new.PublicKey
                                and exists (select 1 from committed.CadreInvite I where I.Key = U.InviteKey and I.IssuerKey = new.VouchOwner)
                    )
                )
        ),
        -- The stored 'vouch' voucher never authorizes a delete; the 'remove' signature rides in
        -- context and is never stored. Or a reap (ValidationKey.AuthorizedDelete).
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.CadrePeer', 'remove', party_id(), old.PeerId, old.StampId), context.Signature, A.Key, 'ed25519'))
                or exists (select 1 from committed.Revocation R where R.TableName = 'CadrePeer' and R.RowKey = old.PeerId and R.StampId = old.StampId)
        ),
        -- A peer re-publishes its own addrs, always-on code and freshness under its own key (cadre-core
        -- peer-record.ts); everything else is immutable and UpdatedAt must increase. Or an owner
        -- re-vouches the row over its current stamp, which also clears VouchUsage: the row then
        -- stands on the signature and its invitation is no longer consulted for it. The owner
        -- branch keeps what the machine itself declares (PublicKey, Multiaddr, Sig, Profile): the
        -- row's stored VouchSig is a valid re-vouch signature, so any machine holding the row can
        -- take this branch. Both branches keep PeerId: renaming a row would drop a machine with
        -- no 'remove' signature and no tombstone.
        -- NOTE: the owner branch may still bump UpdatedAt (reauthorizeCadrePeer's re-broadcast
        -- needs it), which on a self-published row leaves Sig unverifiable until the machine's
        -- next heartbeat re-signs past it; if that window ever matters, pin UpdatedAt here when
        -- old.Sig is not null.
        -- StampId never changes on update: an update that rotated it would leave the old stamp free and
        -- untombstoned, so retiring a stamp is delete plus tombstone. The proof columns are
        -- compared null-safe: VouchSig and VouchUsage are null on one of the two row kinds, and a
        -- bare \`new.X = old.X\` over a null would let a self-publish fill the column in.
        constraint AuthorizedUpdate check on update (
            (
                new.PeerId = old.PeerId
                and new.PublicKey = old.PublicKey
                and new.StampId = old.StampId
                and new.VouchOwner = old.VouchOwner
                and coalesce(new.VouchSig, '') = coalesce(old.VouchSig, '')
                and coalesce(new.VouchUsage, '') = coalesce(old.VouchUsage, '')
                and new.UpdatedAt > coalesce(old.UpdatedAt, 0)
                and verify(
                        digest('CadreControl.CadrePeer', 'publish', party_id(), new.PeerId, new.Multiaddr, cast(new.UpdatedAt as text), coalesce(new.Profile, '')),
                        new.Sig, new.PublicKey, 'ed25519')
            )
                or (
                    new.PeerId = old.PeerId
                    and new.StampId = old.StampId
                    and exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.CadrePeer', 'vouch', party_id(), new.PeerId, new.StampId), context.Signature, A.Key, 'ed25519'))
                    and coalesce(new.VouchOwner, '') = context.OwnerKey
                    and coalesce(new.VouchSig, '') = context.Signature
                    and new.VouchUsage is null
                    and coalesce(new.PublicKey, '') = coalesce(old.PublicKey, '')
                    and coalesce(new.Multiaddr, '') = coalesce(old.Multiaddr, '')
                    and coalesce(new.Sig, '') = coalesce(old.Sig, '')
                    and coalesce(new.Profile, '') = coalesce(old.Profile, '')
                )
        )
    ) with context (OwnerKey text null, Signature text);

    -- A mobile peer's platform push token, self-published so a server peer can push-wake a
    -- suspended app. A resolver re-verifies Sig against the CadrePeer.PublicKey for PeerId
    -- (cadre-core device-token.ts), checks freshness, then hands the token to the push sender.
    table DeviceToken (
        PeerId text primary key,
        Platform text,                  -- 'fcm' | 'apns'
        Token text,                     -- opaque platform device/registration token
        UpdatedAt int null,             -- epoch ms; strictly increases per self-update
        Sig text null,                  -- self-signature over the 'publish' digest
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.DeviceToken C
                where (C.PeerId = new.PeerId or C.StampId = new.StampId)
                    and not exists (select 1 from Revocation R where R.TableName = 'DeviceToken' and R.StampId = C.StampId and R.RowKey = C.PeerId))
        ),
        -- A resurrected token has no freshness ceiling to retire it (resolveDeviceToken defaults
        -- maxAgeMs to infinity), so stamp retirement is what makes a clear stick.
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'DeviceToken' and R.StampId = new.StampId)
        ),
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'DeviceToken' and R.StampId = old.StampId and R.RowKey = old.PeerId)
        ),
        -- The owner signs the whole row, nullable columns as '', so a replayed approval can only
        -- reproduce the row it approved (cadre-core peer-authorization.ts deviceTokenAddDigest).
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(
                digest(
                    'CadreControl.DeviceToken', 'add', party_id(),
                    new.PeerId,
                    new.Platform,
                    new.Token,
                    coalesce(cast(new.UpdatedAt as text), ''),
                    coalesce(new.Sig, ''),
                    new.StampId
                ),
                context.Signature, A.Key, 'ed25519'))
        ),
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.DeviceToken', 'remove', party_id(), old.PeerId, old.StampId), context.Signature, A.Key, 'ed25519'))
                or exists (select 1 from committed.Revocation R where R.TableName = 'DeviceToken' and R.RowKey = old.PeerId and R.StampId = old.StampId)
        ),
        -- Self-update only: Platform and Token may change, PeerId and StampId may not, UpdatedAt
        -- must increase. No owner re-touch branch: one outside the monotonicity rule would let a
        -- captured approval roll UpdatedAt back; an owner correcting a row deletes and re-inserts.
        constraint AuthorizedUpdate check on update (
            new.PeerId = old.PeerId
            and new.StampId = old.StampId
            and new.UpdatedAt > coalesce(old.UpdatedAt, 0)
            and exists (select 1 from CadrePeer P where P.PeerId = new.PeerId and verify(
                    digest('CadreControl.DeviceToken', 'publish', party_id(), new.PeerId, new.Platform, new.Token, cast(new.UpdatedAt as text)),
                    new.Sig, P.PublicKey, 'ed25519'))
        )
    ) with context (OwnerKey text null, Signature text);

    -- Each machine's own signed statement of the peer id it uses in one strand, and of whether it
    -- serves that strand (Role). The id derives from the machine's private identity seed (cadre-core
    -- strandTransportKey), so no other machine can compute it, and a machine removal needs it to tell
    -- the removed machine's Strand.MemberPeer binding from its siblings'. A row is a permanent fact:
    -- the derivation is deterministic, and a removed machine's rows are how its orphaned bindings
    -- stay attributed to it. So no stamp, no tombstone and no delete, and no Revocation.RowIsGone
    -- branch. Being immutable, the row fixes the role at the machine's first publish for the strand.
    -- Role: null means the machine serves the strand, that is, stores its blocks, because that is
    -- what every row written before the column existed meant; 'client' means it runs the strand
    -- without storing any of it (docs/concepts.md). Per strand rather than per machine, because a
    -- node's strandCohortMember role is a node setting and nothing stops one node from being
    -- reconfigured between strands.
    -- Two signed forms, because the framed digest is injective over its field list. A row with Role
    -- null is signed over (StrandId, PeerId, StrandPeerId), exactly as under version 4, so a serving
    -- machine's row is byte-identical to one written then and a machine still on version 4 verifies
    -- it. A row with Role set is signed over those three and Role; a version-4 machine verifies it
    -- against the three-field form, fails, and drops it, which leaves that machine where it was
    -- before the client had a row. One digest over coalesce(Role, '') would instead change the form
    -- every serving machine signs, and a version-4 reader would then drop every new serving row.
    -- The check defers (it has a subquery), so a CadrePeer row written in the same transaction
    -- counts. A node that does not hold the machine's CadrePeer row yet refuses the insert, and the
    -- writer tries again later. The check runs only on the node that takes the insert, and it cannot
    -- tell whether PublicKey is really the key behind PeerId, so a reader re-verifies Sig against the
    -- key derived from PeerId (ControlDatabase.queryStrandPeers) and judges PeerId against the
    -- membership views.
    table StrandPeer (
        StrandId text,              -- a Strand.Id or JoinedStrand.Id
        PeerId text,                -- the machine's control peer id (CadrePeer.PeerId)
        StrandPeerId text,          -- that machine's peer id in the strand's own network
        Role text null,             -- null: the machine serves the strand; 'client': it stores none of it
        Sig text,                   -- the machine's signature over the 'add' digest, in the form Role selects
        primary key (StrandId, PeerId),
        constraint NoReplace check on insert (
            not exists (select 1 from committed.StrandPeer C where C.StrandId = new.StrandId and C.PeerId = new.PeerId)
        ),
        constraint Immutable check on update, delete (false),
        constraint KnownStrandPeerRole check (new.Role is null or new.Role = 'client'),
        constraint Authorized check on insert (
            exists (select 1 from CadrePeer P where P.PeerId = new.PeerId and (
                (new.Role is null and verify(digest('CadreControl.StrandPeer', 'add', party_id(), new.StrandId, new.PeerId, new.StrandPeerId), new.Sig, P.PublicKey, 'ed25519'))
                or (new.Role is not null and verify(digest('CadreControl.StrandPeer', 'add', party_id(), new.StrandId, new.PeerId, new.StrandPeerId, new.Role), new.Sig, P.PublicKey, 'ed25519'))
            ))
        )
    );

    -- An open invitation to form a strand with this party.
    table FormationInvite (
        Token text primary key,     -- a random string
        sAppId text,                -- the app of the strand to be formed
        ExpiresAt datetime null,
        TotalUses int null check (TotalUses >= 0),
        ValidationUrl text null,    -- web hook sent the disclosure; a ValidationKey then signs off each redemption
        StrandId text null,         -- bound invite: the host strand consent is recorded against;
                                    -- null: the responder provisions a fresh open strand per redemption
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.FormationInvite C where C.Token = new.Token or C.StampId = new.StampId)
        ),
        -- The owner signs the whole row, nullable columns as ''.
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(
                digest(
                    'CadreControl.FormationInvite', 'add', party_id(),
                    new.Token,
                    new.sAppId,
                    coalesce(cast(new.ExpiresAt as text), ''),
                    coalesce(cast(new.TotalUses as text), ''),
                    coalesce(new.ValidationUrl, ''),
                    coalesce(new.StrandId, ''),
                    new.StampId
                ),
                context.Signature, A.Key, 'ed25519'))
        ),
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(
                digest(
                    'CadreControl.FormationInvite', 'remove', party_id(),
                    old.Token,
                    old.sAppId,
                    coalesce(cast(old.ExpiresAt as text), ''),
                    coalesce(cast(old.TotalUses as text), ''),
                    coalesce(old.ValidationUrl, ''),
                    coalesce(old.StrandId, ''),
                    old.StampId
                ),
                context.Signature, A.Key, 'ed25519'))
        ),
        -- Insert and delete only, so the consent parameters cannot change under a signature.
        constraint Immutable check on update (false)
    ) with context (OwnerKey text, Signature text);

    -- Append-only record of formation invite redemptions, one row per redemption.
    table FormationUsage (
        Token text,                 -- the FormationInvite redeemed
        UsageStampId text,          -- single-use nonce minted by the joining peer, signed into its 'consent' digest
                                    -- and the approver's 'vouch' digest. The primary key: this table never
                                    -- deletes, so the key alone makes a nonce permanent and there is no
                                    -- NotRevoked pair here. Two nodes that have not converged can each admit
                                    -- the same nonce: a duplicated audit row, never a join nobody approved.
        PeerKey text,               -- the joining peer's ed25519 public key (base64url); its peer id derives from it
        PeerSig text,               -- the joiner's signature over the 'consent' digest (PeerConsented)
        Disclosure text,
        StrandId text,
        StrandStampId text,         -- the Strand.StampId this consent names: one strand row, not an id forever
                                    -- (Strand.AuthorizedInsert). Not unique: a bound invite's redeemers share
                                    -- a host strand.
        primary key (UsageStampId),
        constraint NoReplace check on insert (
            not exists (select 1 from committed.FormationUsage C where C.UsageStampId = new.UsageStampId)
        ),
        constraint InsertOnly check on update, delete (false),
        -- The use cap counts the pre-transaction snapshot, so concurrent redeemers on separate
        -- nodes can over-admit by their number; both rows survive and removal is owner-gated. A
        -- strict per-token sequence was rejected: a lost race would silently drop a consented
        -- join. Two usage rows for one token in one transaction read the same count; no writer
        -- does that.
        -- A ValidationUrl invite needs a sign-off verified against a STORED ValidationKey row;
        -- context.ValidationKey only selects which row, so a redeemer cannot approve itself with
        -- a throwaway key. The sign-off covers (Token, UsageStampId, StrandId, PeerKey,
        -- Disclosure), so it buys exactly one row; StrandStampId is not bound because the
        -- unbound path mints it inside the redeeming transaction. Removing the key later does
        -- not revisit rows it approved.
        -- A bound invite may only name its own host strand. An unbound invite may name any
        -- existing strand, which burns a use and forecloses that id's consent-seating: harmless.
        -- Neither digest of this table binds party_id(), alone in this schema: the joiner signs
        -- its consent before the responder's party id reaches it (it arrives in the result
        -- frame) and with a key made fresh for this one formation, and the outside approver
        -- behind ValidationUrl is sent only the five fields below. Both digests bind the
        -- invitation Token, a random secret seated in one party's FormationInvite table, so
        -- replaying either in another party needs that party's owner to seat the same token in
        -- its own database, and the only database harmed would be its own.
        constraint Authorized check on insert (
            exists (
                select 1 from FormationInvite FI
                    where FI.Token = new.Token
                        and (FI.TotalUses is null or FI.TotalUses > (select count(1) from committed.FormationUsage U where U.Token = new.Token))
                        and (FI.ExpiresAt is null or FI.ExpiresAt > context.Now)
                        and (FI.ValidationUrl is null or exists (
                            select 1 from ValidationKey VK
                                where VK.Key = context.ValidationKey
                                    and verify(digest('CadreControl.FormationUsage', 'vouch', new.Token, new.UsageStampId, new.StrandId, new.PeerKey, new.Disclosure), context.ValidationSignature, VK.Key, 'ed25519')))
                        and (FI.StrandId is null or FI.StrandId = new.StrandId)
            )
        ),
        -- A usage row may only name a strand row that exists, so a consent record cannot be held
        -- in reserve to re-seat an id after its removal.
        constraint StrandExists check (exists (select 1 from Strand S where S.Id = new.StrandId and S.StampId = new.StrandStampId)),
        -- The joiner proves it agreed. PeerKey is its own key, so there is nothing for a writer to
        -- substitute; stored on the row so any reader can re-check it (verifyFormationConsent).
        -- StrandId and the party id are not signed: the joiner cannot know them when it signs
        -- (Authorized, above).
        constraint PeerConsented check on insert (
            verify(digest('CadreControl.FormationUsage', 'consent',
                          new.Token, new.UsageStampId, new.PeerKey, new.Disclosure),
                   new.PeerSig, new.PeerKey, 'ed25519')
        )
    ) with context (Now datetime, ValidationKey text null, ValidationSignature text null);

    -- Serves the per-token reads (the cap count above; cadre-core's countFormationUsage,
    -- readToken and hasOutstandingFormationInvite) on an append-only table. Its cross-machine
    -- convergence is guarded by the integration scenario strand-formation-concurrent-redemption.
    index FormationUsageByToken on FormationUsage (Token);

    -- An owner-signed invitation to join this cadre as a machine, redeemable on the owner's
    -- behalf by any member machine (ControlDatabase.redeemCadreInvite). It admits a machine
    -- and grants nothing else; ownership is an OwnerGrant. The invitation is a keypair, not a
    -- bearer token: the row holds the public half and the holder proves possession by signing
    -- with the private half (CadreInviteUsage.InvitePossessed), so a member that only relays
    -- it can neither admit a machine of its own choosing with it nor spend its uses. Rows are
    -- never deleted: a device admitted
    -- through one carries no owner signature of its own, and its membership is the chain
    -- invitation -> usage -> peer row, verified at read time, so the row must outlive every
    -- device it admitted. Withdrawing an invitation is an owner-signed Revocation tombstone
    -- over the row's stamp with the row kept (Revocation.RowIsGone); liveness is read as no
    -- tombstone, unexpired, uses left, issuer still an owner (CadreInviteUsage.Authorized).
    -- NOTE: expired and withdrawn rows accumulate for the life of the party; the same tripwire
    -- as hasOutstandingFormationInvite applies (ControlDatabase.hasLiveCadreInvite). An owner
    -- retires a device's dependency on its invitation by re-vouching the row (the owner branch
    -- of CadrePeer.AuthorizedUpdate).
    table CadreInvite (
        Key text primary key,       -- the invitation's ed25519 public key (base64url)
        PeerId text null,           -- the device this invitation is for; null: whoever redeems first designates it
        ExpiresAt datetime null,
        TotalUses int null check (TotalUses >= 0),
        IssuerKey text,             -- the owner that signed the row (== insert context.OwnerKey). A reader checks it
                                    -- against its node-local anchor, never against the replicated OwnerKey table.
        IssuerSig text,             -- that owner's 'add' signature (== insert context.Signature), stored so any reader
                                    -- can re-verify the row from the holder's copy or the replicated one
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.CadreInvite C where C.Key = new.Key or C.StampId = new.StampId)
        ),
        -- A withdrawn invitation cannot be re-seated from the signed copy its holder keeps, on
        -- any node that holds the tombstone (schema header for the node that does not).
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'CadreInvite' and R.StampId = new.StampId)
        ),
        -- The owner signs the whole row, nullable columns as '' (cadre-core cadreInviteRowFields),
        -- and the stored issuer pair must be the pair verified here, as CadrePeer pins its voucher.
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(
                digest(
                    'CadreControl.CadreInvite', 'add', party_id(),
                    new.Key,
                    coalesce(new.PeerId, ''),
                    coalesce(cast(new.ExpiresAt as text), ''),
                    coalesce(cast(new.TotalUses as text), ''),
                    new.StampId
                ),
                context.Signature, A.Key, 'ed25519'))
            and coalesce(new.IssuerKey, '') = context.OwnerKey
            and coalesce(new.IssuerSig, '') = context.Signature
        ),
        constraint NoUpdate check on update (false),
        -- Never deleted (table comment). Withdrawal is the tombstone alone.
        constraint NoDelete check on delete (false)
    ) with context (OwnerKey text, Signature text);

    -- Append-only record of cadre invitation redemptions, one row per redemption: the proof a
    -- CadrePeer row was admitted by consent rather than by an owner signature.
    table CadreInviteUsage (
        UsageStampId text primary key,  -- nonce minted by the redeeming device and signed into both signatures
                                        -- below. The primary key: this table never deletes, so the key alone
                                        -- makes a nonce permanent and there is no NotRevoked pair here. Two nodes
                                        -- that have not converged can each admit the same nonce (FormationUsage).
        InviteKey text,                 -- the CadreInvite redeemed
        PeerId text,                    -- the redeeming device: the identity multihash of PeerKey. The writer
                                        -- asserts the pair and a reader re-derives it (verifyInvitationAdmission);
                                        -- the schema cannot unwrap a multihash.
        PeerKey text,                   -- the redeeming device's ed25519 public key (base64url)
        PeerStampId text,               -- the CadrePeer.StampId this usage seats: one row incarnation, not a peer id
                                        -- forever. Minted by the writer inside the redeeming transaction and not
                                        -- signed (FormationUsage.StrandStampId).
        InviteSig text,                 -- by the invitation's private key over the 'redeem' digest: proof of possession
        PeerSig text,                   -- by PeerKey over the 'consent' digest: the device agreed to join
        constraint NoReplace check on insert (
            not exists (select 1 from committed.CadreInviteUsage C where C.UsageStampId = new.UsageStampId)
        ),
        constraint InsertOnly check on update, delete (false),
        -- The invitation is read from the pre-transaction snapshot, so an invitation cannot be
        -- seated and redeemed in one transaction (the CadrePeer consent branch rests on that).
        -- NOTE: accepted tradeoff — the use cap counts committed usage, so two redeemers racing
        -- for a single-use machine invitation on different machines may both be admitted until
        -- merge, and after merge both rows stand (FormationUsage.Authorized). Serializing would
        -- need cross-machine coordination the control plane does not have; the mitigations are
        -- the single-use default, the targeted form, and the owner seeing the extra machine and
        -- removing it. Revisit if the control plane gains a cross-machine sequencer. The owner
        -- grant's half of this tradeoff is at OwnerGrantUsage.Authorized. An issuer removed
        -- since issuing takes its outstanding invitations with it (the committed.OwnerKey
        -- clause, which a tombstone alone satisfies); devices it already admitted stay members.
        constraint Authorized check on insert (
            exists (
                select 1 from committed.CadreInvite I
                    where I.Key = new.InviteKey
                        and not exists (select 1 from Revocation R where R.TableName = 'CadreInvite' and R.StampId = I.StampId)
                        and (I.ExpiresAt is null or I.ExpiresAt > context.Now)
                        and (I.TotalUses is null or I.TotalUses > (select count(1) from committed.CadreInviteUsage U where U.InviteKey = new.InviteKey))
                        and (I.PeerId is null or I.PeerId = new.PeerId)
                        and exists (select 1 from committed.OwnerKey K where K.Key = I.IssuerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = K.StampId))
            )
        ),
        -- Verified against the invitation key itself: the member writing the row can check this
        -- signature but, holding only the public half, cannot produce it.
        constraint InvitePossessed check on insert (
            verify(digest('CadreControl.CadreInviteUsage', 'redeem', party_id(), new.InviteKey, new.UsageStampId, new.PeerKey),
                   new.InviteSig, new.InviteKey, 'ed25519')
        ),
        -- The device proves it agreed (FormationUsage.PeerConsented).
        constraint PeerConsented check on insert (
            verify(digest('CadreControl.CadreInviteUsage', 'consent', party_id(), new.InviteKey, new.UsageStampId, new.PeerKey),
                   new.PeerSig, new.PeerKey, 'ed25519')
        ),
        -- Deferred, so the same-transaction peer insert counts: a usage row can never be held in
        -- reserve to seat a row later (FormationUsage.StrandExists). PeerKey must be the key the
        -- peer row stores, so the usage names the admitted machine's own key and no other.
        constraint PeerExists check (exists (
            select 1 from CadrePeer P where P.PeerId = new.PeerId and P.StampId = new.PeerStampId and P.PublicKey = new.PeerKey
        ))
    ) with context (Now datetime);

    -- Serves the cap count above and the liveness reads (cadre-core countCadreInviteUsage,
    -- hasLiveCadreInvite) on an append-only table, as FormationUsageByToken does.
    index CadreInviteUsageByInvite on CadreInviteUsage (InviteKey);

    -- An owner-signed grant of ownership to whoever holds the grant's private half: it seats an
    -- OwnerKey row for a key the holder generates or already holds, and admits no machine (a
    -- machine is admitted by a CadreInvite; peer identity and ownership are unrelated, so the
    -- row names no peer id). The grant is a keypair as the invitation is: the row holds the
    -- public half, the holder proves possession by signing with the private half
    -- (OwnerGrantUsage.GrantPossessed), and the member machine that writes the redemption can
    -- verify that signature but never produce it, so it cannot seat an owner for itself. Rows
    -- are never deleted: a key seated through one carries no owner signature of its own, and
    -- its proof is the chain grant -> usage -> OwnerKey row, verified at read time, so the row
    -- must outlive every key it seated. Withdrawal is an owner-signed Revocation tombstone over
    -- the row's stamp with the row kept (Revocation.RowIsGone); liveness is read as no
    -- tombstone, unexpired, uses left, issuer still an owner (OwnerGrantUsage.Authorized).
    -- NOTE: expired and withdrawn rows accumulate for the life of the party, as CadreInvite's.
    -- The label is the issuer's: it is bound into the grant's signature and the seated OwnerKey
    -- row must carry it (the grant branch of OwnerKey.Authorized), so a key seated on a fresh
    -- device during recovery needs no naming prompt, and nothing the holder writes names it.
    table OwnerGrant (
        Key text primary key,       -- the grant's ed25519 public key (base64url)
        Label text null,            -- the label the seated OwnerKey row carries, chosen by the issuer
        ExpiresAt datetime null,    -- null: never. The writer defaults to a short expiry; a lifetime with
                                    -- no end is the issuer's explicit choice (a backup grant)
        TotalUses int null check (TotalUses >= 0),
        IssuerKey text,             -- the owner that signed the row (== insert context.OwnerKey); a reader checks
                                    -- it against its node-local anchor, never against the replicated OwnerKey table
        IssuerSig text,             -- that owner's 'add' signature (== insert context.Signature), stored so any
                                    -- reader can re-verify the row from the holder's copy or the replicated one
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.OwnerGrant C where C.Key = new.Key or C.StampId = new.StampId)
        ),
        -- A withdrawn grant cannot be re-seated from the signed copy its holder keeps, on any
        -- node that holds the tombstone (schema header for the node that does not).
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'OwnerGrant' and R.StampId = new.StampId)
        ),
        -- Never empty, as OwnerKey.LabelLength: the add digest binds coalesce(Label, '').
        constraint LabelLength check (
            Label is null or length(Label) between 1 and 64
        ),
        -- The owner signs the whole row, nullable columns as '' (cadre-core ownerGrantRowFields),
        -- and the stored issuer pair must be the pair verified here, as CadreInvite pins its issuer.
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(
                digest(
                    'CadreControl.OwnerGrant', 'add', party_id(),
                    new.Key,
                    coalesce(new.Label, ''),
                    coalesce(cast(new.ExpiresAt as text), ''),
                    coalesce(cast(new.TotalUses as text), ''),
                    new.StampId
                ),
                context.Signature, A.Key, 'ed25519'))
            and coalesce(new.IssuerKey, '') = context.OwnerKey
            and coalesce(new.IssuerSig, '') = context.Signature
        ),
        constraint NoUpdate check on update (false),
        -- Never deleted (table comment). Withdrawal is the tombstone alone.
        constraint NoDelete check on delete (false)
    ) with context (OwnerKey text, Signature text);

    -- Append-only record of owner-grant redemptions, one row per redemption: the proof an
    -- OwnerKey row was seated by consent rather than by an owner signature.
    table OwnerGrantUsage (
        UsageStampId text primary key,  -- nonce minted by the holder and signed into both signatures below. The
                                        -- primary key: this table never deletes, so the key alone makes a nonce
                                        -- permanent and there is no NotRevoked pair here (CadreInviteUsage).
        GrantKey text,                  -- the OwnerGrant redeemed
        SeatedKey text,                 -- the owner key seated (base64url ed25519): the holder's, fresh or already held
        SeatedStampId text,             -- the OwnerKey.StampId this usage seats: one row incarnation, not a key
                                        -- forever. Minted by the writer inside the redeeming transaction and not
                                        -- signed (CadreInviteUsage.PeerStampId).
        GrantSig text,                  -- by the grant's private key over the 'redeem' digest: proof of possession
        OwnerSig text,                  -- by SeatedKey over the 'consent' digest: the holder holds the key it seats
        constraint NoReplace check on insert (
            not exists (select 1 from committed.OwnerGrantUsage C where C.UsageStampId = new.UsageStampId)
        ),
        constraint InsertOnly check on update, delete (false),
        -- The grant is read from the pre-transaction snapshot, so a grant cannot be seated and
        -- redeemed in one transaction (the grant branch of OwnerKey.Authorized rests on that).
        -- NOTE: accepted tradeoff — the use cap counts committed usage, so two holders of one
        -- single-use grant redeeming on different machines may both be seated until merge, and
        -- after merge both rows stand (CadreInviteUsage.Authorized). Serializing would need
        -- cross-machine coordination the control plane does not have; the mitigations are the
        -- defaults the writer sets (single use and a 15-minute expiry, a longer lifetime only
        -- when the user chooses one) and the owner seeing the extra key in the owner-key list
        -- and removing it. Revisit if the control plane gains a cross-machine sequencer. An
        -- issuer removed since issuing takes its outstanding grants with it (the
        -- committed.OwnerKey clause, which a tombstone alone satisfies); keys it already
        -- seated stay owners.
        constraint Authorized check on insert (
            exists (
                select 1 from committed.OwnerGrant G
                    where G.Key = new.GrantKey
                        and not exists (select 1 from Revocation R where R.TableName = 'OwnerGrant' and R.StampId = G.StampId)
                        and (G.ExpiresAt is null or G.ExpiresAt > context.Now)
                        and (G.TotalUses is null or G.TotalUses > (select count(1) from committed.OwnerGrantUsage U where U.GrantKey = new.GrantKey))
                        and exists (select 1 from committed.OwnerKey K where K.Key = G.IssuerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = K.StampId))
            )
        ),
        -- Verified against the grant key itself: the member writing the row can check this
        -- signature but, holding only the public half, cannot produce it.
        constraint GrantPossessed check on insert (
            verify(digest('CadreControl.OwnerGrantUsage', 'redeem', party_id(), new.GrantKey, new.UsageStampId, new.SeatedKey),
                   new.GrantSig, new.GrantKey, 'ed25519')
        ),
        -- The holder proves it holds the key being seated (CadreInviteUsage.PeerConsented).
        constraint OwnerConsented check on insert (
            verify(digest('CadreControl.OwnerGrantUsage', 'consent', party_id(), new.GrantKey, new.UsageStampId, new.SeatedKey),
                   new.OwnerSig, new.SeatedKey, 'ed25519')
        ),
        -- Deferred, so the same-transaction OwnerKey insert counts: a usage row can never be
        -- held in reserve to seat a row later (CadreInviteUsage.PeerExists).
        constraint SeatedExists check (
            exists (select 1 from OwnerKey K where K.Key = new.SeatedKey and K.StampId = new.SeatedStampId)
        )
    ) with context (Now datetime);

    -- Serves the cap count above and the liveness reads (cadre-core countOwnerGrantUsage,
    -- listOwnerGrantStatuses) on an append-only table, as CadreInviteUsageByInvite does.
    index OwnerGrantUsageByGrant on OwnerGrantUsage (GrantKey);

    -- A private set of tables this party has installed (quereus-plugin-sereus connectToExtension):
    -- the party's own record of its consent, replicated to every machine so each one knows what is
    -- installed and a UI can list it. The extension's tables are stored as collections of this
    -- party's control network under the extension's id, not in this schema; this row only says the
    -- party installed it. An owner adds the row and an owner removes it with a tombstone, exactly
    -- as for ValidationKey: the row is public data that can be written again.
    table Extension (
        Id text primary key,        -- the extension id. Deliberately NOT checked here: the id becomes a
                                    -- Quereus schema name, a collection-id segment and a journal label,
                                    -- and cadre-core's assertExtensionId guards every seam that turns it
                                    -- into one, which is where an id becomes dangerous. A check here would
                                    -- catch a bug on the writing machine only
                                    -- (blocked/decide-whether-cluster-members-revalidate-writes). The same
                                    -- arrangement, for the same reason, as a strand id replicated in from
                                    -- another machine (cadre-core storage-scope.ts assertStrandScopeKey).
        InstalledVersion integer,   -- the extension's own schema version at install: what the party
                                    -- consented to, kept as provenance a UI can show. NEVER updated, and
                                    -- this table has no update branch, because it is NOT the version
                                    -- anything runs: each machine's own catalog records that, which is what
                                    -- lets a machine on an older release keep working while a sibling
                                    -- updates (docs/cadre/control-schema.md → "Mixed versions in one
                                    -- party"). So do not read it as authoritative, and do not add a
                                    -- monotonic update branch to keep it current.
        StampId text unique,
        constraint NoReplace check on insert (
            not exists (select 1 from committed.Extension C
                where (C.Id = new.Id or C.StampId = new.StampId)
                    and not exists (select 1 from Revocation R where R.TableName = 'Extension' and R.StampId = C.StampId and R.RowKey = C.Id))
        ),
        constraint NotRevoked check on insert (
            not exists (select 1 from Revocation R where R.TableName = 'Extension' and R.StampId = new.StampId)
        ),
        constraint RevocationRecorded check on delete (
            exists (select 1 from Revocation R where R.TableName = 'Extension' and R.StampId = old.StampId and R.RowKey = old.Id)
        ),
        constraint NoUpdate check on update (false),
        constraint AuthorizedInsert check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.Extension', 'add', party_id(), new.Id, cast(new.InstalledVersion as text), new.StampId), context.Signature, A.Key, 'ed25519'))
        ),
        -- Owner-signed over the stored row, or a reap, as ValidationKey.AuthorizedDelete is: a
        -- committed tombstone naming this exact row incarnation lets a node that was offline at
        -- removal time delete the stale row unsigned (ControlDatabase.reapRevokedRow).
        constraint AuthorizedDelete check on delete (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.Extension', 'remove', party_id(), old.Id, old.StampId), context.Signature, A.Key, 'ed25519'))
                or exists (select 1 from committed.Revocation R where R.TableName = 'Extension' and R.RowKey = old.Id and R.StampId = old.StampId)
        )
    ) with context (OwnerKey text, Signature text);

    -- Append-only retirement record for the stamps of removed rows of every guarded table, with
    -- the removed row's key. Every append is owner-signed, so the growth surface is the owner
    -- keys. A party founded before genesis created every control collection may hold one marker
    -- row, ('Revocation', 'ledger', 'opened'), which retires nothing: an owner filed it so this
    -- table had a collection. Nothing files it now. Readers filter on their own guarded
    -- TableName, and queryRevocations skips it. A 'CadreInvite' or 'OwnerGrant' row withdraws
    -- an invitation or a grant whose row stays (the table comments).
    table Revocation (
        TableName text,             -- 'OwnerKey' | 'ValidationKey' | 'Strand' | 'StrandPartyKey' |
                                    -- 'PendingStrandPartyKey' | 'JoinedStrand' | 'JoinRequest' | 'CadrePeer' |
                                    -- 'DeviceToken' | 'Extension' | 'CadreInvite' | 'OwnerGrant', or
                                    -- 'Revocation' for an older party's marker
        RowKey text,                -- primary key of the removed row
        StampId text,               -- the retired stamp; on an 'OwnerKey' row also 'removal:<n>', the number a
                                    -- removal of an owner key claims (ControlDatabase.deleteOwnerKey), which
                                    -- names no row's stamp
        ReissuedAt integer default 0,   -- bumped by an owner-signed re-issue so a tombstone committed while the
                                        -- node was alone can be re-written and so re-broadcast; nothing reads it
        SignerKey text null,        -- the owner that filed the tombstone (== insert context.OwnerKey)
        SignerSig text null,        -- that owner's 'remove' signature (== insert context.Signature). A node that
                                    -- received the row by replication re-verifies the pair and judges SignerKey
                                    -- against its node-local trusted-owner anchor (cadre-core
                                    -- verifyRevocationSigner), not against this replicated table.
        -- Keyed on the stamp: one row key may carry several tombstones over its life.
        primary key (TableName, StampId),
        -- Retirement is permanent.
        constraint NoDelete check on delete (false),
        -- Pinned at 0 so an owner cannot seat a tombstone at a counter its own re-issues cannot pass.
        constraint FreshTombstone check on insert (new.ReissuedAt = 0),
        -- A re-issue moves nothing but the counter, and only upward. The signer pair stays the
        -- filing owner's; the re-issuing owner's signature rides in context only.
        constraint ReissueOnly check on update (
            new.TableName = old.TableName and new.RowKey = old.RowKey
                and new.StampId = old.StampId and new.ReissuedAt > old.ReissuedAt
                and coalesce(new.SignerKey, '') = coalesce(old.SignerKey, '')
                and coalesce(new.SignerSig, '') = coalesce(old.SignerSig, '')
        ),
        -- A stamp is retired only once its row is gone (deferred, so the same-transaction delete
        -- counts). Keyed on the stamp, not RowKey: a node that converges on a re-admission before
        -- the earlier removal's tombstone must still accept that tombstone. Retiring a stamp that
        -- never existed is harmless: stamps carry 128 random bits (generateStampId). For
        -- 'CadreInvite' and 'OwnerGrant' there is no row-gone test: a tombstone there is a
        -- withdrawal, and the row stays (the table comments). The last branch admits the marker
        -- row an older party may hold, and nothing else under 'Revocation'; nothing files it now.
        -- NOTE: drop this branch, REVOCATION_LEDGER_MARKER and the readers' skip together with the
        -- next CONTROL_SCHEMA_VERSION change that already needs a migration.
        constraint RowIsGone check on insert (
            (new.TableName = 'OwnerKey' and not exists (select 1 from OwnerKey K where K.StampId = new.StampId))
                or (new.TableName = 'CadrePeer' and not exists (select 1 from CadrePeer P where P.StampId = new.StampId))
                or (new.TableName = 'ValidationKey' and not exists (select 1 from ValidationKey V where V.StampId = new.StampId))
                or (new.TableName = 'Strand' and not exists (select 1 from Strand S where S.StampId = new.StampId))
                or (new.TableName = 'StrandPartyKey' and not exists (select 1 from StrandPartyKey K where K.StampId = new.StampId))
                or (new.TableName = 'PendingStrandPartyKey' and not exists (select 1 from PendingStrandPartyKey K where K.StampId = new.StampId))
                or (new.TableName = 'JoinedStrand' and not exists (select 1 from JoinedStrand J where J.StampId = new.StampId))
                or (new.TableName = 'JoinRequest' and not exists (select 1 from JoinRequest J where J.StampId = new.StampId))
                or (new.TableName = 'DeviceToken' and not exists (select 1 from DeviceToken D where D.StampId = new.StampId))
                or (new.TableName = 'Extension' and not exists (select 1 from Extension E where E.StampId = new.StampId))
                or (new.TableName = 'CadreInvite')
                or (new.TableName = 'OwnerGrant')
                or (new.TableName = 'Revocation' and new.RowKey = 'ledger' and new.StampId = 'opened')
        ),
        -- Owner-signed over the whole row under its own domain tag, so the delete's 'remove'
        -- signature filed in the same transaction never doubles as the tombstone's. Ungated, any
        -- writer could evict a peer party-wide and block its re-admission. RowKey is not checked
        -- against the retired row here (that would reject a tombstone re-issued later, or filed on
        -- a node that never held the row); each guarded table's RevocationRecorded binds it
        -- instead. Reads live OwnerKey like the sibling tables. An older party's marker was signed
        -- under this rule too. The stored signer pair must be the pair verified here.
        constraint Authorized check on insert (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId) and verify(digest('CadreControl.Revocation', 'remove', party_id(), new.TableName, new.RowKey, new.StampId), context.Signature, A.Key, 'ed25519'))
                and coalesce(new.SignerKey, '') = context.OwnerKey
                and coalesce(new.SignerSig, '') = context.Signature
        ),
        -- Distinct 'reissue' tag, binding ReissuedAt, so neither approval replays as the other.
        constraint AuthorizedReissue check on update (
            exists (select 1 from OwnerKey A where A.Key = context.OwnerKey
                and not exists (select 1 from Revocation R where R.TableName = 'OwnerKey' and R.StampId = A.StampId)
                and verify(digest('CadreControl.Revocation', 'reissue', party_id(),
                                  new.TableName, new.RowKey, new.StampId, cast(new.ReissuedAt as text)),
                           context.Signature, A.Key, 'ed25519'))
        )
    ) with context (OwnerKey text, Signature text);
}`;

/** The name the control schema is declared under; Quereus compares schema names without regard to case. */
export const CONTROL_SCHEMA_NAME = 'CadreControl';

/** The statement that applies {@link CONTROL_SCHEMA_DECLARATION}, run only after the store has been checked against it. */
export const APPLY_CONTROL_SCHEMA = `apply schema ${CONTROL_SCHEMA_NAME};`;

/** The whole control schema as `schemas/control.qsql` holds it: the declaration, then the apply. */
export const CONTROL_SCHEMA = `${CONTROL_SCHEMA_DECLARATION}

${APPLY_CONTROL_SCHEMA}
`;

/**
 * The declaration statement of a control schema file (`ControlDatabaseConfig.schemaPath`),
 * cut from the file's own text.
 *
 * Refuses a file that is anything other than one `declare schema CadreControl { … }`
 * followed by one plain `apply schema CadreControl` — the shape of {@link CONTROL_SCHEMA}.
 * `loadSchema` runs its own {@link APPLY_CONTROL_SCHEMA} once the store has been checked,
 * so any other statement in the file, or an option on its apply, would be dropped or run
 * unchecked.
 */
export function controlSchemaFileDeclaration(source: string): string {
	const statements = new Parser().parseAll(source);
	const [declaration, apply] = statements;
	if (statements.length !== 2
		|| declaration.type !== 'declareSchema' || !isControlSchemaName(declaration.schemaName)
		|| apply.type !== 'applySchema' || !isControlSchemaName(apply.schemaName)
		|| apply.options !== undefined || apply.toVersion !== undefined || apply.withSeed === true
		|| declaration.loc === undefined) {
		throw new Error(
			`A control schema file must hold exactly \`declare schema ${CONTROL_SCHEMA_NAME} { … }\` ` +
			`followed by \`${APPLY_CONTROL_SCHEMA}\`, the shape of schemas/control.qsql.`
		);
	}
	return source.slice(declaration.loc.start.offset, declaration.loc.end.offset);
}

function isControlSchemaName(name: string | undefined): boolean {
	return name?.toLowerCase() === CONTROL_SCHEMA_NAME.toLowerCase();
}
