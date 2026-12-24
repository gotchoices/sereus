description: Our example chat app checks a signature when a message is saved and then throws the signature away, so nobody who receives the message can check it. Keep the signature with the message, and show app developers how to do the same.
architecture: docs/schema-guide.md#audit-columns-and-signature-checks
files: schemas/chat.qsql, docs/schema-guide.md ("Mutation context", "Audit columns and signature checks", "Limits and accepted tradeoffs"), packages/quereus-plugin-sereus/test/e2e/chat-schema.e2e.spec.ts, packages/quereus-plugin-sereus/test/schema-guide-examples.spec.ts (runs the guide's SQL; read only), schemas/control.qsql (`StrandPeer.Sig`, `Revocation.SignerKey`, the existing pattern; read only), docs/architecture.md, docs/platforms/reference-apps.md (one-line descriptions of chat.qsql)
difficulty: medium
----

# Rows that need trust carry their own proof

In `schemas/chat.qsql` every signature is a mutation context value: it is supplied with the statement, checked on the writing machine, and lost. A machine that later receives the row cannot repeat the check. Only the writing machine runs these checks today (`decide-whether-cluster-members-revalidate-writes`), so a member running modified software can store a message under another member's name and nobody can tell. After this change each signed row holds its signature and the public key that made it, and any reader can verify it.

No app loads `chat.qsql`; the e2e spec is its only consumer, and it reads the file itself. There is no embedded copy to keep in step. `chat-simple.qsql` leaves cryptography out on purpose and must not change.

## Design

### Stored columns replace the signature context variables

Each table gains `SignerKey string` and `Signature string`, both not null. The checks read `new.SignerKey` and `new.Signature` directly, so the stored values are the ones verified and no equality check between a column and a context value is needed (the `StrandPeer.Sig` idiom in `control.qsql`). Every `ParticipantKey`, `ParticipantSignature`, `InvitationKey` and `InvitationSignature` context variable goes. `Message` and `Attachment` keep `with context (now datetime)`; the other tables declare no context.

`UsedInvitation` gains only `Signature`: its signer is the invitation, whose public key is already the row's `Key`.

### Two constraints, for two questions

Each table separates them:

- `SignatureValid`: is the signature good? It reads this row only, so any reader can repeat it.
- The existing authorization constraint, name unchanged (`InsertValid`, `UpdateValid`, `MessageAuthorized`, `AttachmentAuthorized`, `ResponseAuthorized`): may this key speak for this participant? It reads other rows. `UsedInvitation.RedemptionAuthorized` becomes `SignatureValid`, because there the two questions are the same one.

`SignatureValid` reads one row, so it runs at the write, before the deferred constraints. A test that expects a deferred constraint such as `MessageExists` must therefore supply a good signature.

### What each signature covers

The first two fields bind the table and the purpose, as `strand.qsql` does. Every other column is covered, timestamps included.

| Table | Digest |
| --- | --- |
| `Invitation` | `digest('Chat.Invitation', 'add', Key, OneTime, CanInvite)` |
| `UsedInvitation` | `digest('Chat.UsedInvitation', 'redeem', Key, ParticipantId)` |
| `Participant` | `digest('Chat.Participant', 'set', Id, Name, CanInvite, Revision)` |
| `ParticipantKey` | `digest('Chat.ParticipantKey', 'add', ParticipantId, Key)` |
| `Message` | `digest('Chat.Message', 'add', Id, Timestamp, ParticipantId, Content)` |
| `Attachment` | `digest('Chat.Attachment', 'add', MessageId, Sequence, Timestamp, Type, Filename, Content)` |
| `Response` | `digest('Chat.Response', 'add', OriginalId, ResponseId)` |

### The first invitation signs itself, and nothing is unsigned

Today the first `Invitation` and the first `Participant` are unsigned, which would force nullable proof columns and leave the founder's row unverifiable. Instead:

- The first invitation is signed by its own key: `new.SignerKey = new.Key` and the existing pair of counts on `Invitation` (`committed` = 0, live <= 1). The count of `committed.Participant` is no longer needed, because every participant now needs an invitation.
- `Participant.InsertValid` loses its bootstrap branch. The founder redeems the first invitation like anyone else. The spec's `seedChat` already redeems it for the founder, and `ParticipantKey` already required that.

### Renames carry a revision

`Participant` is the one table that allows an update. The rename overwrites `SignerKey` and `Signature` with the participant's own, over the whole new row. A stored signature can be read by every member, which makes the replay described in today's `NOTE` on `UpdateValid` easy, so that note's concern is now settled in the schema: add `Revision integer`, 0 on insert and `old.Revision + 1` on update, and cover it with the signature. Remove the note.

A rename replaces the invitation's signature on the row. The admission is still provable, because `UsedInvitation` is insert-only and keeps its own. A reader deciding whether a participant may invite should require both `Participant.CanInvite` and that the redeemed `Invitation.CanInvite` is true, since a renamed row is signed only by the participant.

### The view

```sql
view MessageProof as
    select M.Id,
        verify(digest('Chat.Message', 'add', M.Id, M.Timestamp, M.ParticipantId, M.Content), M.Signature, M.SignerKey, 'ed25519') as SignatureValid,
        exists (select 1 from ParticipantKey K where K.ParticipantId = M.ParticipantId and K.Key = M.SignerKey) as KeyRegistered
    from Message M;
```

Two columns, because a good signature by an unregistered key and a bad signature are different findings. One view is enough; a comment says the other tables verify the same way, each with the digest in its own `SignatureValid`.

### How a reader decides that a key may speak for a participant

This goes in the guide, and in short form in a comment on the view:

- The key must have a `ParticipantKey` row for that participant.
- That row carries its own proof: signed by another key of the same participant, or by the invitation the participant redeemed (`UsedInvitation`, signed by the invitation's key).
- An invitation is signed by a key of a participant who may invite, and so on back to the first invitation, which signs itself.
- The reader must know the first invitation's key from somewhere other than the table, because anyone can write a row that signs itself. `KeyRegistered` alone therefore trusts the `ParticipantKey` rows this machine holds.
- Some rules cannot be repeated from rows: "this was the participant's first key" and "this one-time invitation was unspent" compared the row with the database before the write. A reader who finds two keys signed by one invitation for one participant, or two redemptions of a one-time invitation, has found a conflict that the app must settle.

### Reference schema (prototyped)

This text was applied to a real strand on file storage and written through. All the stored rows verified, before and after the strand was closed and reopened, and the altered-copy query under "Tests" gave false for each of the six columns. Reuse it, keeping the file's existing column comments and the constraint comments that still hold. `Response` was not prototyped; it follows `Attachment`.

```sql
    table Invitation (
        Key string, OneTime boolean, CanInvite boolean, SignerKey string, Signature string,
        primary key (Key),
        constraint InsertOnly check on update, delete (false),
        constraint SignatureValid check on insert (verify(digest('Chat.Invitation', 'add', new.Key, new.OneTime, new.CanInvite), new.Signature, new.SignerKey, 'ed25519')),
        constraint InsertValid check on insert (
            (new.SignerKey = new.Key and (select count(1) from committed.Invitation) = 0 and (select count(1) from Invitation) <= 1)
            or exists (select 1 from ParticipantKey K join Participant M on K.ParticipantId = M.Id where K.Key = new.SignerKey and M.CanInvite))
    );
    table UsedInvitation (
        Key string, ParticipantId string, Signature string,
        primary key (Key, ParticipantId),
        constraint InsertOnly check on update, delete (false),
        constraint SignatureValid check on insert (verify(digest('Chat.UsedInvitation', 'redeem', new.Key, new.ParticipantId), new.Signature, new.Key, 'ed25519')),
        constraint ValidUsage check (exists (select 1 from Invitation I where I.Key = new.Key and (not I.OneTime
            or ((select count(1) from committed.UsedInvitation U where U.Key = new.Key) = 0 and (select count(1) from UsedInvitation U where U.Key = new.Key) <= 1)))),
        constraint ParticipantValid check (exists (select 1 from Participant M where M.Id = new.ParticipantId))
    );
    table Participant (
        Id string, Name string check (length(Name) between 1 and 255), CanInvite boolean, Revision integer, SignerKey string, Signature string,
        primary key (Id),
        constraint CantDelete check on delete (false),
        constraint SignatureValid check (verify(digest('Chat.Participant', 'set', new.Id, new.Name, new.CanInvite, new.Revision), new.Signature, new.SignerKey, 'ed25519')),
        constraint UpdateValid check on update (new.Id = old.Id and new.CanInvite = old.CanInvite and new.Revision = old.Revision + 1
            and exists (select 1 from ParticipantKey K where K.ParticipantId = new.Id and K.Key = new.SignerKey)),
        constraint InsertValid check on insert (new.Revision = 0 and exists (select 1 from Invitation I join UsedInvitation U on I.Key = U.Key and U.ParticipantId = new.Id
            where I.Key = new.SignerKey and (I.CanInvite or not new.CanInvite)))
    );
    table ParticipantKey (
        ParticipantId string, Key string, SignerKey string, Signature string,
        primary key (ParticipantId, Key),
        constraint InsertOnly check on update, delete (false),
        constraint SignatureValid check on insert (verify(digest('Chat.ParticipantKey', 'add', new.ParticipantId, new.Key), new.Signature, new.SignerKey, 'ed25519')),
        constraint InsertValid check on insert (
            (exists (select 1 from UsedInvitation U where U.ParticipantId = new.ParticipantId and U.Key = new.SignerKey)
                and (select count(1) from committed.ParticipantKey K where K.ParticipantId = new.ParticipantId) = 0
                and (select count(1) from ParticipantKey K where K.ParticipantId = new.ParticipantId) <= 1)
            or exists (select 1 from committed.ParticipantKey K where K.ParticipantId = new.ParticipantId and K.Key = new.SignerKey))
    );
    index ParticipantKeyByKey on ParticipantKey (Key);
    table Message (
        Id integer, Timestamp datetime, ParticipantId string, Content string, SignerKey string, Signature string,
        primary key (Id),
        constraint InsertOnly check on update, delete (false),
        constraint TimeValid check (new.Timestamp between context.now - timespan('5 min') and context.now + timespan('5 min')),
        constraint SignatureValid check on insert (verify(digest('Chat.Message', 'add', new.Id, new.Timestamp, new.ParticipantId, new.Content), new.Signature, new.SignerKey, 'ed25519')),
        constraint IdValid check (new.Id >= 0 and (new.Id = 0 or exists (select 1 from Message M where M.Id = new.Id - 1))),
        constraint MessageAuthorized check on insert (exists (select 1 from ParticipantKey K where K.Key = new.SignerKey and K.ParticipantId = new.ParticipantId))
    ) with context (now datetime);
    view MessageProof as
        select M.Id,
            verify(digest('Chat.Message', 'add', M.Id, M.Timestamp, M.ParticipantId, M.Content), M.Signature, M.SignerKey, 'ed25519') as SignatureValid,
            exists (select 1 from ParticipantKey K where K.ParticipantId = M.ParticipantId and K.Key = M.SignerKey) as KeyRegistered
        from Message M;
    table Attachment (
        MessageId integer, Sequence integer, Timestamp datetime, Type string, Filename string null, Content blob, SignerKey string, Signature string,
        primary key (MessageId, Sequence),
        constraint InsertOnly check on update, delete (false),
        constraint SignatureValid check on insert (verify(digest('Chat.Attachment', 'add', new.MessageId, new.Sequence, new.Timestamp, new.Type, new.Filename, new.Content), new.Signature, new.SignerKey, 'ed25519')),
        constraint MessageExists check on insert (exists (select 1 from Message M where M.Id = new.MessageId)),
        constraint TimeValid check (new.Timestamp between context.now - timespan('5 min') and context.now + timespan('5 min')),
        constraint AttachmentAuthorized check on insert (exists (select 1 from Message M join ParticipantKey K on K.ParticipantId = M.ParticipantId where M.Id = new.MessageId and K.Key = new.SignerKey))
    ) with context (now datetime);
```

## Documentation (docs/schema-guide.md)

Run `yarn check:docs`: the document is limited to 6,000 words and a paragraph to 120; fenced code is not counted.

**"Audit columns and signature checks".** The current example is the mistake this ticket fixes: `actor_key` is a context value, so a stored `op_sig` cannot be verified. Replace it with the example below (it applies, accepts a signed row and verifies it), then state the rule: **a check can be repeated by a reader only if everything it uses is in the row, or in other rows the reader has.** Context values are gone after the write, so for each one the author decides whether to store it. Cover:

- The three kinds of check, as the example labels them.
- A check against the current time cannot be repeated as of the original moment. A signed timestamp proves what the writer stated, not when the row was written, unless someone else signs the time.
- A check against `committed.` rows or an absence cannot be repeated either, for the same reason.
- Cover every column that matters, and start the digest with the table and the purpose, so a signature for one table cannot be reused in another.
- Sign the value the column stores. A `datetime` column stores the engine's own form, so sign the result of `datetime(?)`; a signature over `2026-01-01T00:00:00.000Z` is refused. `digest` also distinguishes a boolean from an integer.
- A good signature and the key's right to speak are separate questions; give the steps above.
- A signer's key withdrawn later: the signature is still good, and whether the row counts is the app's decision. `chat.qsql` has no way to withdraw a key.
- Size: an ed25519 public key is 43 characters of base64url and a signature 86, so 129 bytes of text per row, plus the column overhead.
- A signature is not bound to a strand. Use a fresh key per strand, or include a strand-specific value in the digest.

```sql schema
table author_keys (
  author text,
  key    text,
  constraint pk_author_keys primary key (author, key)
);

table documents (
  id         text primary key,
  title      text,
  content    text,
  author     text,
  created_at datetime,
  signer_key text,   -- the ed25519 public key that made the signature
  signature  text,   -- over every column above signer_key

  -- Repeatable by any reader: uses this row only
  constraint signature_valid check (
    verify(digest('documents', 'set', new.id, new.title, new.content, new.author, new.created_at),
           new.signature, new.signer_key, 'ed25519')
  ),
  -- Repeatable by a reader that also has author_keys
  constraint signer_is_author check (
    exists (select 1 from author_keys k where k.author = new.author and k.key = new.signer_key)
  ),
  -- Not repeatable: context.now is gone after the write
  constraint time_valid check on insert (
    new.created_at between context.now - timespan('5 min') and context.now + timespan('5 min')
  )
) with context (
  now datetime
);

view v_document_proof as
  select d.id,
         verify(digest('documents', 'set', d.id, d.title, d.content, d.author, d.created_at),
                d.signature, d.signer_key, 'ed25519') as signature_valid,
         exists (select 1 from author_keys k where k.author = d.author and k.key = d.signer_key) as key_registered
    from documents d;
```

**"Mutation context".** After `secured_objects`, one sentence: its key and signature are not stored, so only the writing machine can check them; link to the section above.

**"Limits and accepted tradeoffs".** Extend the "Timestamps and other context values are unverified" item: a signature stored in the row can be verified by any reader, a context value cannot. Say that whether other members repeat a row's checks is undecided and cite `decide-whether-cluster-members-revalidate-writes`. Do not rewrite the guide's opening or its other statements about re-execution; that ticket owns them.

## Edge cases & interactions

- **Signature good, key unregistered.** `MessageAuthorized` refuses it at the write; a stored one shows `SignatureValid` true and `KeyRegistered` false. Test at the write (the sweep's `Message` insert cell).
- **Null or malformed key or signature.** Not null refuses the first; `verify` returns false rather than throwing for the second. By inspection.
- **Null `Filename`.** `digest` gives null its own tag. The existing lifecycle case covers it.
- **Boolean, blob and datetime columns after storage.** The digest must be the same over the value read back. See the new test.
- **A replayed rename.** Refused by `UpdateValid` through `Revision`. Extend the existing rename case by repeating the same statement.
- **A second self-signed invitation.** Refused by `InsertValid` once one is committed. Use this as the sweep's `Invitation` insert cell.
- **A key vouching for itself, or a spent invitation adding a second key.** Still refused through `committed.ParticipantKey`. Existing cases.
- **Update and delete on insert-only tables.** Still refused by `InsertOnly`. An update of `Message` or `Attachment` must still supply `now`, because `TimeValid` reads it.
- **Concurrent redeemers and concurrent first keys.** Unchanged by this ticket and still not tested; the spec's header says so.
- **Cost of the view.** One signature check per row read. Record as a `NOTE:` on the view: filter by `Id`, or keep the result in the app, if a long history is slow to list.
- **Reuse in another strand.** `NOTE:` in the file header, with the per-strand key advice.
- **Follow-on ticket.** `feat-schema-guide-shows-how-to-close-a-set` waits on this slug and builds on the guide section. Keep the section's heading so links hold.

## Tests

In `chat-schema.e2e.spec.ts`, one new test: **a stored row verifies from its columns alone, and changing any covered column makes it fail.** Seed, close and reopen the strand on the same storage (the helper needs a fixed strand id), then:

- `select * from App.MessageProof` shows true and true for every message.
- An `Invitation` row (booleans) and an `Attachment` row (blob) verify through a `verify(digest(…))` select over their stored columns.
- For each of `Id`, `Timestamp`, `ParticipantId`, `Content`, `SignerKey` and `Signature`, the view's own query over an altered copy of the row gives `SignatureValid` false. Stored rows cannot be edited, so shadow the table: take the view's text from `db.schemaManager.getSchema('App').getView('MessageProof').sql`, drop its `create view … as` prefix, and run `with Message as (select <columns, one altered> from App.Message where Id = 0), ParticipantKey as (select * from App.ParticipantKey) <view query>`. This tests the shipped view and not a copy of its digest.

The rest is updating existing cases to the new columns. A helper that signs and inserts a row would remove most of the repetition. In the sweep, sign the forged inserts correctly with the attacker's key so that each authorization constraint, not `SignatureValid`, is what refuses them; `UsedInvitation` is the exception. Add no other tests.

Running the spec takes about two minutes, mostly imports. Its stale-build guard may stop it if `../optimystic` is being edited (it did once during planning). Do not build the sibling: see `tickets/rules/sibling-repos.md`.

## TODO

- Rewrite `schemas/chat.qsql` to the design above, including its header comment, the seating example in the `Participant` comment, and the comments that describe the unsigned bootstrap, the context variables or the digest that left out the timestamp.
- Update `seedChat`, the lifecycle case and the sweep in `chat-schema.e2e.spec.ts`, and its comments; add the one new test.
- Update `docs/schema-guide.md` as listed.
- Adjust the one-line descriptions of `chat.qsql` in `docs/architecture.md` and `docs/platforms/reference-apps.md` if they no longer fit ("signed writes" becomes signed rows).
- Run `yarn workspace @serfab/quereus-plugin-sereus test`, that package's `typecheck`, and `yarn lint`.
