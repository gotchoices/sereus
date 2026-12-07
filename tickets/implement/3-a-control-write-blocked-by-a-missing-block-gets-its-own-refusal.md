description: When a machine turns a guest away because part of its own network's settings database is held only by a machine that is offline, it answers with the same code it uses for a passing hiccup — so the guest keeps retrying something that cannot succeed and nobody is told what is actually wrong. That failure should have a refusal of its own that says so.
architecture: docs/strands/formation.md#formation-rejection-codes
files: packages/cadre-core/src/member-redemption.ts (`writeFailureRefusal`), packages/cadre-core/src/control-retry.ts (`causeChain`, `reportsUnreachableCohort` — the type-matching style to copy), packages/cadre-core/src/strand-formation-rejection.ts (`FormationRejectionCode`, `FORMATION_REJECTION_RETRYABLE`), packages/cadre-core/src/cadre-invite-protocol.ts (its code union and retryable table), packages/cadre-core/src/owner-grant-protocol.ts (same), docs/strands/formation.md, docs/cadre/membership.md, docs/cadre/owner-keys.md
difficulty: medium
----

**From [gotchoices/sereus#79](https://github.com/gotchoices/sereus/issues/79)**, planned from `plan/2-answerable-invitation-refused-for-a-control-block-only-the-inviter-held`, which lists this as a direction of its own: "A block-unavailable failure of the usage write is not a transient conflict. Give it a code a joiner can tell apart, and say whether retrying helps."

Independent of `implement/2-a-claimed-node-holds-the-partys-control-database-before-the-claim-returns`, which removes the main way a machine gets into this state. This ticket is what makes the state legible when it happens anyway, so it is worth landing either way; neither ticket waits on the other, and they touch different files.

## What happens today

A redemption's write into the control database — a guest's consent row, a device's cadre-invite usage row, an owner grant's usage row — reads the collection it writes to. On a machine that has never read nor received that collection, and whose only other holder is offline, that read fails with Optimystic's `BlockUnavailableError`. The reporter's node logged it:

```
⚠ Control write abandoned [formation-usage] after 1/3 attempt(s) (declined): insert failed: Block NQ0F9k… is unavailable (named-by-log): the repo could not determine whether it exists
```

`named-by-log` means the asking machine's own log names the block — so it knows the block exists — but its view of that block's cohort held only itself, so there was nobody to ask. The remedy is another machine, not another attempt.

`isRetriableControlWriteFailure` correctly declines to retry it (only the `peers-unreachable` and `cohort-unreachable` reasons are worth re-presenting; `control-retry.ts` explains each). But the refusal the asker then receives comes from `writeFailureRefusal`, whose only two answers are `conflict` ("The redemption write failed transiently; nothing was recorded") and `internal` ("Internal redemption error"). Both are marked retryable in all three protocols, so the guest keeps trying a machine that cannot succeed until its own patience runs out — 60 s in the reported case — and both sentences are untrue: nothing was transient and nothing was internal.

## The change

One site: `writeFailureRefusal` in `member-redemption.ts`, which all three redemption protocols classify their write failures with (`strand-formation-manager.ts`, `cadre-invite-protocol.ts`, `owner-grant-protocol.ts`). Fixing it there gives all three the same answer, which is right — the same failure reaches all three on a machine in this state.

Add one code, **`control-data-unreachable`**, retryable **yes**:

> Part of this party's own control database has never reached this machine, and the machine that holds it cannot be asked. Nothing was recorded.

Retryable yes, and the reason matters: retrying *this* machine does not help until the holder returns, but the asker's next move is another machine, which is what retryable means on the wire in all three protocols. A final code would make a joiner give up on a party whose other machines can answer.

Detection, matched by **type** over `causeChain(error)`, in the style `reportsUnreachableCohort` already uses and for the reason its comment gives: `BlockUnavailableError` imported from `@optimystic/db-core`, any link of the chain. Place the test **after** the retriable check, so the two reasons that are worth re-presenting keep answering `conflict` and only the reasons a retry cannot improve on — `named-by-log`, `claimed-elsewhere`, `unmaterializable` — reach the new code. Say in a comment why the order is that way round, because reversing it silently changes which failures stop retrying.

Then, in each of the three protocols: add the code to its union and `true` to its retryable table. No per-protocol logic; the reason string is shared.

The operator's record already exists and needs nothing: `StrandFormationManager.refuseProvisioning` writes one `console.warn` per refused session naming the code and the underlying failure, and the control write's own abandonment line is the one quoted above.

## Edge cases & interactions

- **A chain carrying both a `BlockUnavailableError` and something retriable.** The order above decides it: retriable wins and the answer stays `conflict`. By inspection, stated in the comment.
- **An error rebuilt as a plain `Error` from its text, or built by a second loaded copy of `@optimystic/db-core`.** It fails `instanceof` and falls through to `internal`, exactly as `reportsUnreachableCohort` and `reportsCohortOutOfSpace` already accept. Both of those record the direction they fail in; record it here too. By inspection.
- **A build that does not know the code.** All three protocols already read an unknown code as `'unrecognized'` and retryable, so a mixed-version party degrades to today's behaviour. Verified by inspection of each protocol's decoder.
- **The three retryable tables must stay total.** Each is a `Record` over its union, so a missed entry is a type error rather than a runtime surprise. Verified by `yarn typecheck`.
- **A schema constraint refusal that mentions a block.** `constraintRefusal` runs before `writeFailureRefusal` in every caller, so a named constraint still wins. By inspection.

## Tests

One: the classifier's branch. Nothing in `packages/cadre-core/test/` covers `writeFailureRefusal` today, so this is a new file over that one function — a `BlockUnavailableError` with a non-retriable reason answers `control-data-unreachable`, and one with `peers-unreachable` still answers `conflict`. That is branching logic pinned to a named piece of the specification (which reasons a retry can improve on), and it is the pair that would break if the order were reversed. Nothing else here earns a test: the three unions and tables are enforced by the type checker, and the doc tables by `yarn check:docs`.

## Documentation

- `docs/strands/formation.md` → "Formation rejection codes": one table row. Its `conflict` row stays as it is.
- `docs/cadre/membership.md` → "Rejection codes" (cadre invitations): one table row.
- `docs/cadre/owner-keys.md` → the owner-grant rejection table at the end: one table row.

Keep each cell inside the 50-word table-cell budget `yarn check:docs` enforces, and say the same thing in all three: this machine lacks part of the party's own control database and the machine holding it cannot be asked, so ask another machine.

## TODO

- Add `control-data-unreachable` to `writeFailureRefusal`, matched by type over `causeChain`, after the retriable check, with a comment on why that order.
- Add the code and its `true` retryable entry to `FormationRejectionCode`, the cadre-invite union and the owner-grant union.
- Add the unit spec for the two-reason pair.
- Add the three documentation table rows; run `yarn check:docs`.
- `yarn lint`, `yarn typecheck`, `yarn workspace @serfab/cadre-core test`.
- Run `packages/integration-tests` scenarios that assert on redemption refusal codes — at least `strand-formation-e2e`, `strand-formation-concurrent-redemption` and `cadre-invite-row-unreplicated` — in the foreground with no redirection.
