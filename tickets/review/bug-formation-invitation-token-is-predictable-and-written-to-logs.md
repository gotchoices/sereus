description: The secret code inside an invitation to share a database used to come from a random-number source not meant for secrets, and was printed into diagnostic logs and error messages. It is now drawn from the platform's cryptographic random source, and only a short non-reversible tag of it is ever printed.
architecture: docs/strands/formation.md#formation-invitations
files: packages/cadre-core/src/secret-tag.ts, packages/cadre-core/src/formation-token.ts, packages/cadre-core/src/strand-solicitation.ts, packages/cadre-core/src/control-database.ts, packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/control-formation-recorder.ts, packages/cadre-core/src/formation-approval.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/strand-id.ts, packages/cadre-core/src/control-retry.ts, packages/cadre-core/src/relay-reservation.ts, packages/cadre-core/src/pending-join-runner.ts, packages/reference-app-rn/src/uuid.ts, packages/reference-app-ns/app/settings/settings-view-model.ts, packages/integration-tests/src/harness/test-network.ts, packages/cadre-core/test/strand-solicitation.spec.ts, packages/cadre-core/test/formation-token-redaction.spec.ts, eslint.config.mjs, docs/strands/formation.md
difficulty: medium
repro: verified
----

# Review: the formation invitation token is minted from the CSPRNG and never logged

All four phases landed. The reproduction from the implement ticket no longer holds; see "What to re-verify" for the exact output.

## What changed

**Arm 1 — the mint.** `mintFormationToken()` is new in `packages/cadre-core/src/formation-token.ts`: `invite-` plus `randomBytes(128, 'base64url')` from `@optimystic/quereus-plugin-crypto`, so 29 characters against the old 30 and no clock value in it. It is exported from the package entry. `StrandSolicitationService.createOpenInvitation` calls it, and so does the integration harness's `createInvitation` (`test-network.ts`), which no longer carries its own copy of the old expression. The harness's strand ids on line 83 were left alone, as the ticket said.

**Arm 2 — the tag.** `packages/cadre-core/src/secret-tag.ts` is new and holds `secretDigest` (the full base64url framed SHA-256 of a bearer secret) and `secretTag` (its first 8 characters). `ControlDatabase.pendingJoinId` is now one line calling `secretDigest`, so the `JoinRequest.Id` of an invitation and the tag its log lines carry can never drift apart — the tag is a prefix of the row key, which is what lets an operator line a log up against the row.

Every site in the implement ticket's inventory was converted: 22 debug lines across seven modules, the three inline messages, and the `message` of `MissingHostStrandError`, `FormationAbortedError` and `InvitationExhaustedError`. Each converted line reads `tag=` rather than `token=` so nobody mistakes the value for the credential. Two things worth a reviewer's eye:

- **One line the inventory missed:** `strand-formation-manager.ts:548` logs `err.token` off a caught `InvitationExhaustedError` (`'invitation exhausted for token %s: %d of %d use(s)'`). Converted. The sweep the ticket described — `grep -n "token" <file> | grep -E "log\(|throw new|super\("` — was re-run over every file afterwards and over all of `packages/cadre-core/src`; nothing else token-bearing remains. The remaining hits are the constructor call sites that hand a token *into* the three error classes, which is where the tagging now happens.
- **`InvitationExhaustedError` tags its `token` for all three tables,** as the ticket's first option proposed — no second constructor argument. A `CadreInvite.Key` or `OwnerGrant.Key` is a public key that could have been printed in full; the class comment says so and says why one rule in one place was preferred, and the redemption protocols still log those keys in full on their own adjacent lines, so nothing became harder to correlate. If a reviewer disagrees, the change is local to that one `super(...)`.

**Arm 3 — the guards.** Both halves of the ticket's arm 3 landed; the token-in-a-log-line guard turned out clean, so there is no `NOTE:` admitting a missing guard.

- `MATH_RANDOM_GUARD` flags the member access `Math.random`, not the call, so a bare `Math.random` handed on as a function value is caught too. `pending-join-runner.ts:278` is exactly that shape and the `CallExpression` selector the ticket suggested missed it — caught because `reportUnusedDisableDirectives` failed on the directive placed there.
- `TOKEN_IN_LOG_GUARD` has two selectors: `token` or `….token` as a direct argument of `log(...)`, and either interpolated into a template literal under a `new …Error(…)` or a `super(…)`. A wrapping call (`secretTag(token)`) is not a direct child of either, so the converted sites pass.

**Documentation.** The limits bullet is now just "the token is the only credential" — the clock-and-`Math.random` sentence and the prediction warning are gone, the trusted-channel advice stays. The envelope bullet under "Formation invitations" gained one sentence saying the token is minted from the cryptographic random source and that no log line or error message contains one. `docs/strands/formation.md` is at 5,946 prose words against the 6,000 budget.

## Scope deviation worth a decision

The ticket said to scope `MATH_RANDOM_GUARD` to `packages/*/src` except `packages/integration-tests`. As implemented it covers **everything `PHONE_RUNTIME_SCOPE` covers** minus the integration suite — that is, `packages/*/src`, the phone apps' `packages/*/app` routes, and `packages/cadre-host/ui/src`. The reason is mechanical: flat-config entries replace the rule's options rather than adding to them, so the guard had to be added to the existing `PHONE_RUNTIME_SCOPE` entry, whose `files` already include the app routes. Narrowing it back to `packages/*/src` alone would mean a new entry restating all four other guard sets.

The visible consequence is a **sixth disable directive the ticket did not list**: `packages/reference-app-ns/app/settings/settings-view-model.ts:18`, a demo UUID generator that is the NativeScript twin of `reference-app-rn/src/uuid.ts` (which the ticket did list). Covering it looks like the better outcome — it is first-party source that ships in a reference app — but a reviewer should confirm the wider scope is wanted rather than assume it.

The five directives the ticket did list are all in place, each with its reason: `control-retry.ts` (retry backoff jitter), `relay-reservation.ts` (reservation refresh jitter), `pending-join-runner.ts` (the injectable `random`, retry jitter only), `strand-id.ts` (`mintPlaceholderStrandId`, whose own doc already says it is not unguessable), `reference-app-rn/src/uuid.ts` (demo ids). `.svelte` component scripts are outside the scope, following the precedent `PHONE_RUNTIME_GUARD`'s own comment sets; no `.svelte` file uses `Math.random` today.

## Tests

Two, both at the lowest layer that reproduces the defect.

| Test | What it verifies |
| --- | --- |
| `strand-solicitation.spec.ts`, under `createOpenInvitation`: "mints an unguessable token: 128 random bits, no clock value, never repeated" | Arm 1's reproduction: 16 mints each match `/^invite-[A-Za-z0-9_-]{22}$/`, contain no 13-digit run (an epoch-millisecond reading), and are all distinct. |
| `formation-token-redaction.spec.ts` (new): "keeps the token out of every message raised with one in hand, naming its tag instead" | Arm 2 where it matters most: the `message` of `MissingHostStrandError`, `FormationAbortedError` and `InvitationExhaustedError` excludes the token it was given and includes `secretTag` of it. Thrown messages travel into an app's error reporting and onto screens. |

Nothing pins the 22 debug lines' wording — `TOKEN_IN_LOG_GUARD` covers that class, and 22 wording assertions would pin the wording rather than the property. A draft second case asserting `pendingJoinId === secretDigest` was written and then cut as wiring: `pendingJoinId`'s body *is* that call.

## Tripwires parked in the code

- `eslint.config.mjs`, in `TOKEN_IN_LOG_GUARD`'s comment: the guard matches the two idioms this codebase uses, not every way to lose a token. A token under another name, one passed through a local alias, or one spread into an object a line formats with `%o` passes unflagged.
- `eslint.config.mjs`, same comment: the guard matches on the **name** `token` alone, so a value so named inside cadre-core's source that is not a secret (a parser token, say) would be flagged. None exists today; the answer then is a disable directive saying why that one is not a credential.
- `packages/cadre-core/src/secret-tag.ts` module doc points at that guard, so a reader who finds the helper also finds what mechanically enforces its use.

## Known gaps

- **`secretTag` and `secretDigest` are not exported from the package entry.** Nothing outside cadre-core logs a formation token today — checked `cadre-client`, `cadre-cli`, `cadre-host` and `cadre-provider`: their only `token` log lines concern startup/admin bearer tokens and push-provider tokens, a different subject. If an embedder ever needs to name an invitation in its own log, this becomes a one-line export.
- **Not changed, and deliberately out of scope:** the token is still stored in clear as the `FormationInvite` primary key and replicates to every machine of the inviting party, hosted ones included. Making a formation invitation a key pair whose private half never enters the database — the way `CadreInvite` works — is a protocol change.
- **Two lines left alone on purpose:** `control-database.ts:2736` and `seed-bootstrap.ts:536` concern push-notification device tokens, a different credential with its own handling, and neither prints the token itself (both print a `peerId`).

## What to re-verify

- `yarn lint` (which runs `check-docs`) — clean.
- `yarn workspace @serfab/cadre-core test` — 204 files, 2768 passed, 1 skipped (pre-existing), 364s.
- `yarn workspace @serfab/cadre-core run typecheck`, and the same for `@serfab/integration-tests`, `@serfab/reference-app-rn`, `@serfab/reference-app-ns` — all clean.
- Integration scenarios that exercise the real mint through the harness: `strand-formation-e2e` (22 tests, 69s), then `strand-formation-concurrent-redemption` + `strand-formation-cross-party-seed` + `app-joins-cadre-by-invitation` together (6 tests, 120s). All pass, all well inside the ten-minute budget.
- That the guards actually fire, rather than being dead selectors. A throwaway probe file under `packages/cadre-core/src` containing `log(token)`, `log(contact.token)`, `Math.random()`, a bare `Math.random`, an `Error` whose message interpolates both token forms, and a subclass `super(...)` interpolating a token drew exactly seven `no-restricted-syntax` errors, then was deleted. Worth repeating if a reviewer touches the selectors.
- The behaviour end to end against the built `dist`, with `DEBUG='sereus:cadre:*'` and a `createOpenInvitation('sapp-x', 60000, [])` — this is the implement ticket's reproduction, inverted:

```
sereus:cadre:solicitation Registered minted invitation tag=Uo9Eo5Jb (expires 1796347785915)
sereus:cadre:solicitation Created open invitation: tag=Uo9Eo5Jb (expires 2026-12-04T01:29:45.915Z)
token: invite-QrT9wgL90qPT0pwdnIh6tg (len 29)
Cannot record formation usage for token tag=Uo9Eo5Jb: host strand strand-x is not present
Formation redemption for token tag=Uo9Eo5Jb was aborted before its write was issued
Invitation tag=Uo9Eo5Jb is exhausted: 1 of 1 use(s) already recorded
```
