# Large values in a strand

A strand holds rows, not files. A photo, a document or a recording goes in a **blob** — a large value kept outside the row, named from it by a `blobref` column — and an app puts the bytes and reads them back itself, through a handle on the strand. This doc says what that handle promises, what order an app has to write things in so that no other member sees a reference before the bytes have moved, and what a party of phones can and cannot expect of such a file.

Neighbouring docs: [Writing to a strand](writes.md) · [App schemas](app-schema.md) · [Writing an app schema](../schema-guide.md) · [What a node stores](../cadre/node-storage.md) · [cadre-core API guide](../api.md)

## What a blob is

Optimystic cuts a blob into content-addressed pieces, keeps them outside transactions, copies them to the machines responsible for them, and names the whole from a row by a short reference. The reference carries a digest, and the key network turns that digest into a cohort exactly as it does for a block, so every machine that serves a strand's blocks is in the cohort of some of its blobs. The mechanics — the piece format, the reference trees, fetching, repair — are Optimystic's and documented in [its blobs guide](https://github.com/gotchoices/optimystic/blob/main/docs/blobs.md).

Two consequences shape everything below. A blob is **not** part of a transaction: committing a row that references one does not move any bytes, and no member checks that the bytes exist before voting on that commit. And a blob is **content-addressed**: the same bytes always produce the same reference, whoever puts them and by whichever route.

## Declaring the column

A `blobref` column is text whose value must be a well-formed reference; anything else is refused where it is written. Declare it `null` for a row that may have no attachment yet.

```sql
table Attachment (
  Id        text primary key,
  MessageId text references Message(Id),
  Name      text,
  Content   blobref null
);
```

The column type comes from Optimystic's SQL plugin, which every Sereus strand connection registers. A build that lacks it refuses both opening and writing a catalog record for such a table, naming the table and the column, so an older member cannot quietly make the table unopenable. Adding a `blobref` column is a schema change like any other: raise the app's schema version, and the existing version gate is what keeps an older member from writing to the table ([App schemas](app-schema.md#every-member-on-the-same-schema-version)).

A column of Quereus's built-in `contentref` type is a blob reference column on a strand table too, with the same handle and holds. Use it when one schema must also run on a module that is not Optimystic's. The type itself accepts any text, so on a strand table a value that is not a well-formed reference is refused when the row is written, as a type mismatch naming the column.

## The API

The handle is `StrandDatabase.blobs`, beside `offline`:

```ts
const strand = node.getStrand(strandId);
const blobs = strand?.database?.blobs;
```

Check `database` first, as every other per-strand call does: it is unset while the strand is syncing and while it is hibernating ([cadre-core API guide](../api.md#the-strands-database)). An app that reaches Sereus through the SQL plugin rather than cadre-core finds the same service as `result.blobs` on what `connectToStrand` resolved to.

| Call | What the caller can rely on |
| --- | --- |
| `put(source, options?)` | Stores an async iterable of bytes and resolves `{ ref, size }`. The blob is pinned, so nothing sweeps it while the app decides what to do with the reference. |
| `read(ref, options?)` | The bytes in order, as an async iterable. Fetches what this machine does not hold unless `from: 'here'` says not to. |
| `fetch(ref, options?)` | Brings the whole blob here ahead of a read, for a file the user is about to open. |
| `stat(ref, options?)` | What this machine knows: size, `locality`, bytes held, and the durability last recorded. `probe: true` asks the blob's cohort. |
| `pathAccess()` | The file-path forms, or `undefined` on a backend that has none. See [Putting and reading by file path](#putting-and-reading-by-file-path). |
| `pin(ref, owner)`, `unpin(ref, owner)` | Keeps a blob the app is not yet ready to reference from a row, under a label the app chooses and releases itself. |
| `onProgress(listener)`, `onDurability(listener)` | Fetch progress for one reference, and the durability of a blob as copies of it appear. Each returns an idempotent unsubscribe. |

Listeners taken here die with the database, as table watches do. A reference read out of a row arrives as a plain `string`; `parseBlobRef` turns it back into one the calls above accept, and `isBlobRef` tests a value without throwing. Both, and the error classes a failed read can carry (`BlobUnavailableError`, `BlobCorruptError`, `BlobRefError`, `BlobImportError`), are exported from `@serfab/cadre-core` and from `@serfab/quereus-plugin-sereus`.

### Where to put, and where not to

**Put outside any transaction.** A put is pinned under the transaction open when it started, and a blob put inside a transaction that the transaction never references loses its bytes when that transaction ends — which is the design, not a defect. The normal shape is therefore: put, get the reference, then write the row in its own statement.

**A put that is never referenced is swept.** A blob put outside any transaction is held for 24 hours and then released, so an app that puts bytes and never commits a row naming them loses them deliberately. An app that wants to keep one longer passes an explicit `owner` to `put` and releases that pin itself with `unpin`.

**Do not announce by hand.** The announcement that tells a blob's cohort which committed row references it is made by the commit that stages the reference, and awaited before that commit returns. There is nothing for an app to call and nothing for it to wait on.

## Putting and reading by file path

`await blobs.pathAccess()` resolves to a pair of file-path forms, or `undefined`. With them, `putFile(path)` stores a file and `readToFile(ref, path)` writes one back out, and the bytes never cross the JavaScript boundary. The measured difference on a phone is large: about 0.2–0.6 s to store a 1 MB photo natively against 1.1–1.4 s through JavaScript, and 17 ms to write a 1.7 MB file out natively against 2.7–3.4 s.

```ts
const paths = await blobs.pathAccess();
const put = paths ? await paths.putFile(localPath) : await blobs.put(streamOf(localPath));
```

**Branch on `undefined` and keep the stream fallback.** Availability is decided by the strand's piece store, not by a setting: only the Node.js file store can cut a file into pieces and join them back, so path access is present for `cadre-cli`, `cadre-host`, `cadre-provider` and the Node test fixtures, and absent on React Native, NativeScript and in the browser. On a phone today it is always `undefined` (ticket `feat-rn-piece-store-puts-and-reads-blobs-by-file-path`).

**Ask for it when you need it, do not keep it.** The object holds the blob store it was taken over, and hibernating and waking a strand rebuilds that store, so one kept for the life of the strand would go on writing into a store nothing reads.

Sereus turns path access on at the mode `'verify'` everywhere it configures a blob service. `'verify'` imports natively and then reads each imported piece back and hashes it, which keeps the rule that a machine has checked every piece it stores — and that rule is what makes a local read's unhashed fast path sound. The alternative, `'trust'`, takes the store's own native hash instead, leaving the machine able to serve and locally read a piece it never checked.

## The two-commit pattern

Because no member checks for the bytes when it votes, a reference can land in committed state before the bytes have moved anywhere. An app that wants them on the network first commits twice:

- **First, a row that holds only the reference.** This is what authorizes the blob's cohort to store it: the announcement that commit makes is what the cohort acts on.
- **Then, once durability has risen, the row people act on** — the message, the post, the record that makes the attachment visible in the app.

Three rules are specific to Sereus, and are the reason this section exists rather than a link upstream.

**Never wait unconditionally for `majority` or `full`.** Every phone holds blobs on demand by default, so a party of nothing but phones has no member that accepts an announcement, the durability class stays `local` for ever, and a wait on anything above it never returns. Wait with a deadline, show "still only on this device" when it expires, and commit the second row anyway: the reference is resolvable, because a committed reference is always backed by at least the writer's copy, and a reader that cannot reach that copy sees "not yet" rather than a broken file. A party that wants a second copy includes an always-on machine, which is the same answer strand availability already has.

**In offline mode nothing about durability moves.** A queued transaction's reference pins are released, and its blobs announced, only when the queue has finished with it ([Offline mode](writes.md#offline-mode)). An app showing attachment state has to read that as queued, not as failed.

**A full cohort is a deferral, not a failure.** A member with no room answers out-of-space to an announcement; that answer is not remembered and is retried on a later pass. It is not the same thing as the `CohortOutOfSpaceError` a block write raises ([A write the cohort has no room for](writes.md#a-write-the-cohort-has-no-room-for)), which refuses the write outright.

## What holding means for an app

Which machines keep a blob they did not write is the `blobHold` role, and [Holding the network's blobs](../cadre/node-storage.md#holding-the-networks-blobs) owns its behaviour: `eager` on always-on machines, `on-demand` on phones, and what each does with an announcement. Two points matter to an app rather than an operator.

A **client** machine — one that holds no strand blocks — is in no cohort, so its blobs are only ever the ones it put, pinned or read. Its blob service is real and its storage is its own; a copy drain is what gets a blob it put out to the strand's serving machines.

A blob's bytes and a strand's rows share one storage scope per strand per machine, so a put interrupted by hibernation or by the process stopping resumes into the same stores: the pieces it had flushed are still there, and its pin survives if its record was written. A put that got no record written leaves pieces that the piece sweep removes.

Admission needs nothing extra. A closed strand's per-stream check admits by peer rather than by protocol, and the blob protocol is one of the protocols it covers, so a machine this one holds no claim for cannot stat, fetch or announce a blob either ([Closed-strand admission and refusal](admission.md#what-a-refusal-reports)).

## Limits and accepted tradeoffs

- **Path access is Node.js only.** The file store is the only piece store that can cut and join files, so on a phone or in a browser a large value still crosses the JavaScript boundary, at the cost measured on a phone above. Accepted for now because the native store is a per-platform piece of work (ticket `feat-rn-piece-store-puts-and-reads-blobs-by-file-path`); an app must branch on `pathAccess()` in the meantime.
- **`'verify'` costs a hash of every imported piece, and that cost is not measured.** Chosen over `'trust'` because the invariant it keeps — this machine checked every piece it stores — is what a local read's unhashed fast path relies on, while the time `'verify'` already saves is the base64 crossing and the copy out of the host's file library. Revisit by measuring the two modes against each other on a real device; nothing argues for `'trust'` before that.
- **A blob put and never referenced is gone after 24 hours.** Optimystic's default holding period is left as it is, because nothing measured suggests another, and an app that needs longer has `pin` and an owner label of its own. Revisit if an app reports losing an attachment a user was still composing.
- **One process per strand's storage.** A blob store has one writer per machine, and two processes reconciling pins over one store could release a pin the other's open transaction relies on. Sereus gives one storage scope per strand per node and the file and LevelDB stores refuse a second open over one handle, so this is the constraint the block store is already under rather than a new one.
- **No app in this repository uses the column yet.** So nothing here proves durability rising past `local` across two real machines; what is proved end to end is the round trip, the reopen and the file-path forms on one machine, and the two-machine pattern is pinned upstream. Revisit when a reference app attaches a file.
