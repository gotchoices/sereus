description: The same small piece of bookkeeping — remember something for a while, forget it when it goes stale, and never let it grow without limit — has now been written out three times in three places. A comment in the first copy said the third one was the moment to write it once and share it.
files: packages/cadre-core/src/delegate-admission.ts (`DelegateAdmissionStore`), packages/cadre-core/src/strand-admission-proof.ts (`StrandAdmissionGrants`), packages/cadre-core/src/strand-refusal-report.ts (`StrandRefusalReports`)
difficulty: easy
tradeoffs: The three copies are 40 lines each and none of them has ever had a bug, so a maintainer may judge a shared base class worse than the duplication it removes — an abstraction three callers bend in three directions is the usual way that trade goes wrong.
----

# Three copies of the expiring, capped, in-memory store

`packages/cadre-core/src` now holds three classes with the same four private/diagnostic members written out separately: `size`, `clear`, `prune(now)` and `evictAtCap(...)`. Each keeps a `Map` keyed by peer id, prunes stale entries lazily on every read and write, takes an injectable `now` so expiry is testable without fake timers, caps the map so a peer that cycles its id cannot grow it, and is cleared when its owning runtime is released.

- `DelegateAdmissionStore` (`delegate-admission.ts`) — which relay reservations a grant covers.
- `StrandAdmissionGrants` (`strand-admission-proof.ts`) — which peer ids an admission proof placed.
- `StrandRefusalReports` (`strand-refusal-report.ts`) — which refusals a closed strand has already reported, added by `closed-strand-refusal-leaves-no-trace`.

The second of those carries the decision this ticket is the trigger for: *"Two copies of 40 lines is cheaper than the indirection that would remove them; a THIRD store of this shape is the point at which to extract a shared TTL-with-caps base and have both of these extend it."* The third now exists.

## What the third copy claimed was different, and why that does not hold

`StrandRefusalReports`' own comment argued it was not the trigger, on two grounds that do not survive reading the code beside it.

- **"It evicts the longest-ago report rather than the soonest expiry."** With one uniform time-to-live those are the same order: `StrandAdmissionGrants` stores `expiresAt = inserted + ttlMs` for a fixed `ttlMs`, so its soonest expiry IS its longest-ago insert. The two eviction loops differ only in which field they read.
- **"It has no per-key cap."** Both existing copies already express that as `evictAtCap(cap, filter)` and pass `() => true` for the whole-store cap. A base with that signature covers a store with no key dimension by passing the same filter.

The one real difference is that `shouldReport` both reads and records, where the other two have a separate `has`/`grant` pair. That difference lives in the member a shared base would not own.

## What to decide

Whether the base is worth having at all is the first question, and a maintainer may answer no — in which case say so at each of the three sites as an accepted tradeoff, so the next reviewer stops re-finding it, and remove the trigger sentence from `StrandAdmissionGrants` that says otherwise. If the answer is yes, what the base owns is `size`, `clear`, `prune(now)` and `evictAtCap(cap, filter)` over a `Map<string, { ... }>` whose entries carry one timestamp; each subclass keeps its own entry type, its own caps and its own read. The existing specs for all three (`delegate-admission.spec.ts`, `strand-admission-proof.spec.ts`, `strand-refusal-report.spec.ts`) should keep passing untouched — if they need editing, the base took too much.
