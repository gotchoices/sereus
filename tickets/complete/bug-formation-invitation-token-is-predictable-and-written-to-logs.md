description: The secret code inside an invitation to share a database used to come from a random-number source not meant for secrets, and was printed into diagnostic logs and error messages. It is now drawn from the platform's cryptographic random source, and only a short non-reversible tag of it is ever printed.
architecture: docs/strands/formation.md#formation-invitations
files: packages/cadre-core/src/secret-tag.ts, packages/cadre-core/src/formation-token.ts, packages/cadre-core/src/strand-solicitation.ts, packages/cadre-core/src/control-database.ts, packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/control-formation-recorder.ts, packages/cadre-core/src/formation-approval.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/index.ts, packages/cadre-core/src/strand-id.ts, packages/cadre-core/src/control-retry.ts, packages/cadre-core/src/relay-reservation.ts, packages/cadre-core/src/pending-join-runner.ts, packages/reference-app-rn/src/uuid.ts, packages/reference-app-ns/app/settings/settings-view-model.ts, packages/integration-tests/src/harness/test-network.ts, packages/cadre-core/test/strand-solicitation.spec.ts, packages/cadre-core/test/formation-token-redaction.spec.ts, eslint.config.mjs, docs/strands/formation.md, docs/contributing/gates.md
repro: verified
----

# Complete: the formation invitation token is minted from the CSPRNG and never logged

A formation invitation's token is the whole credential a redemption presents: whoever holds a live one is admitted to the strand, and for a closed strand receives its read secret and a membership invitation. It used to be built from the clock and `Math.random`, and it was written in full into 22 debug lines and several thrown messages. It is now `invite-` plus 128 bits from the cross-platform cryptographic random source, and nothing that prints carries more than a short non-reversible tag of it.

## What shipped

**The mint.** `mintFormationToken()` in `packages/cadre-core/src/formation-token.ts` returns `invite-` plus `randomBytes(128, 'base64url')` from `@optimystic/quereus-plugin-crypto` — 22 base64url characters, no clock value. It is the one mint path in production (`CadreNode.createOpenInvitation` delegates to `StrandSolicitationService.createOpenInvitation`, which calls it), and the integration harness's `createInvitation` uses it too, so the harness no longer carries its own copy of the old expression.

**The tag.** `packages/cadre-core/src/secret-tag.ts` holds `secretDigest` (the framed base64url SHA-256 of a bearer secret) and `secretTag` (its first 8 characters). `ControlDatabase.pendingJoinId` is now one call to `secretDigest`, so a `JoinRequest.Id` and the tag its log lines carry cannot drift apart — the tag is a prefix of the row key, which is what lets an operator line a log up against the row. Every one of the 22 debug lines, the three inline messages and the three error classes raised with a token in hand name the token as `tag=` rather than `token=`.

The three error classes now extend `BearerTokenError` (also in `secret-tag.ts`), which holds the token behind a getter over a private field rather than as an own property. That is what keeps the token out of `debug`'s `%o` and out of `JSON.stringify`, as well as out of the message; the review findings below say why that mattered.

**The guards.** Two selector sets in `eslint.config.mjs`, documented in `docs/contributing/gates.md` under "Project guards":

- `MATH_RANDOM_GUARD` flags every reference to `Math.random` — the member access, so a bare `Math.random` handed on as a function value is caught too — in first-party source outside the integration suite. Six sites keep the call with a one-line reason: retry backoff jitter, relay reservation refresh jitter, the injectable `random` of the pending-join runner, `mintPlaceholderStrandId`, and the two reference apps' demo UUID generators.
- `TOKEN_IN_LOG_GUARD` flags a value named `token` handed to `log(...)`, or interpolated into a template literal under a `log(...)`, a `new ...Error(...)` or a `super(...)`, in cadre-core's source. A wrapping call such as `secretTag(token)` passes.

**Documentation.** `docs/strands/formation.md` no longer warns that the token is predictable; its envelope bullet states that the token comes from the cryptographic random source and that no log line or error message contains one. `docs/contributing/gates.md` carries both new guards with their reasons and what they miss.

## Review findings

The implement-stage diff (`ticket(implement): bug-formation-invitation-token-is-predictable-and-written-to-logs`) was read before its handoff summary.

**Found and fixed — the token still reached a debug line in full, through the error objects.** The three error classes raised with a token in hand took it as a `readonly token` constructor parameter, which makes it an own property of the error. `debug`'s `%o` is `util.format`'s `%o`, which is `util.inspect` with `showHidden: true`, so it prints an own property whether or not it is enumerable; `JSON.stringify` prints the enumerable ones, and an `Error`'s own `message` and `stack` are not enumerable, so such an error serialized to its token and almost nothing else. Three live call sites log a caught provisioning failure that way, two of them on the ordinary abort path the formation listener documents: `strand-formation-protocol.ts` in `settleWithinGrace` and in `handleStream`, and `provisionAsResponder`'s catch-all in `strand-formation-manager.ts`, which a `MissingHostStrandError` reaches. Verified by printing the built classes before and after the change: `%o` now renders `[token]: [Getter]` without calling it, `JSON.stringify` omits it, and `err.token` still reads for the one caller that tags it. Fixed with the `BearerTokenError` base class rather than by editing the log lines, so the class is closed at the representation instead of site by site — including sites a future ticket adds.

**Found and fixed — `TOKEN_IN_LOG_GUARD` missed an idiom this package uses.** It matched a token interpolated into a template literal only under a `new ...Error(...)` or a `super(...)`, not under a `log(...)`, so a log line written as a template literal passed unflagged — and that is how `push-notifier-apns.ts` and `push-notifier-fcm.ts` write theirs. The `log(...)` carrier was added to that selector. A throwaway probe file under `packages/cadre-core/src` holding all eight shapes — a token as a log argument, a member expression as a log argument, both template-literal log forms, `Math.random()`, a bare `Math.random`, an `Error` message interpolating a token, and a subclass `super(...)` doing the same — drew exactly eight `no-restricted-syntax` errors, then was deleted.

**Found and fixed — `docs/contributing/gates.md` was left stale.** That document owns the index of the `no-restricted-syntax` guard sets, and it still said "four sets" and listed four. Both new guards are now in its table with their reasons and their known gaps.

**Found and fixed — one log line's wording.** Three sites log the same "Recorded formation usage" message; two read `token tag=%s` and `strand-solicitation.ts` read `tag=%s`. Normalized, so the set greps as one.

**Checked, nothing found.** The mint: `randomBytes`'s first argument is bits, not bytes, so 128 is 16 bytes and 22 base64url characters as the handoff claims, and the generator underneath is `@noble/hashes`'s, which is `crypto.getRandomValues`. The sweep for remaining token-bearing log lines, throws and `super(...)` calls across all of `packages/cadre-core/src`: the only `token` hits left concern startup and admin bearer tokens and push-notification device tokens, a different credential. No log line or status field formats an object that holds a formation token — `describeThrown` returns an `Error`'s `message` and nothing else, and every `%o` in the formation path takes a caught error. Nothing outside cadre-core prints a formation token, and nothing logs an encoded invitation. No code assumes the token's old length or shape. `pendingJoinId` is byte-for-byte the previous digest, so no stored `JoinRequest.Id` changes meaning. The `MATH_RANDOM_GUARD` exemption entry for the integration suite restates exactly the guards that suite's two scopes gave it; the suite is not in `LINK_DEADLINE_SCOPE`, so nothing else comes off with it. The one skipped unit test is `key-store.spec.ts`'s deliberate `skipIf(win32)`, not a disabled failure.

**Confirmed, the handoff's open question.** `MATH_RANDOM_GUARD` covers everything `PHONE_RUNTIME_SCOPE` covers rather than `packages/*/src` alone, which pulled in a sixth disable directive at `packages/reference-app-ns/app/settings/settings-view-model.ts`. That is the better outcome: it is first-party source that ships in a reference app, it is the NativeScript twin of a file the ticket already listed, and narrowing the scope back would mean a new flat-config entry restating four other guard sets. Kept as implemented.

**Considered and not filed.** `push-notifier-shared.ts`'s `redact()` names a push device token by its own first six characters rather than by a digest, so it discloses a prefix of the secret where `secretTag` would disclose nothing. Left alone: a different credential with its own handling, pre-existing, outside this ticket's diff, and the module's own doc states what it does. `control-database.ts` measured 6,190 lines with `wc -l`, which is large, but this ticket's change made it shorter and `backlog/debt-cadre-node-single-file-size` already carries that file by name as evidence — so no new ticket and no new arm, since nothing here grew it.

**Tripwires.** No new ones. The two the implement pass parked in `eslint.config.mjs`'s `TOKEN_IN_LOG_GUARD` comment were revised in place: the gap about a token on an object formatted with `%o` now says the formation errors are structurally safe and points at `BearerTokenError`, leaving a plain object carrying a token as the remaining gap, and the note that `token` is also a word for a non-secret stands unchanged.

**Tests.** Two, both at the lowest layer that reproduces a defect, and no others added.

- `strand-solicitation.spec.ts`, "mints an unguessable token: 128 random bits, no clock value, never repeated" — the reproduction of the predictable mint. Kept as written.
- `formation-token-redaction.spec.ts`, "keeps the token out of every rendering of an error raised with one in hand" — widened from the message alone to the message, `format('%o', error)` and `JSON.stringify(error)`, which is the reproduction of the leak this review found, plus one line that the token is still reachable for the caller that tags it. One test for one behaviour, rather than a second file.

Nothing pins the 22 debug lines' wording: `TOKEN_IN_LOG_GUARD` covers that class mechanically, and 22 wording assertions would pin the wording rather than the property.

## Validation

- `yarn lint`, which runs `check-docs` — clean.
- `yarn workspace @serfab/cadre-core test` — 204 files, 2,768 passed, 1 skipped, 362 s. Run twice: once with the review's fix in, and again after the log-wording and documentation edits.
- `yarn workspace @serfab/cadre-core run typecheck`, and the same for `@serfab/integration-tests`, `@serfab/reference-app-rn` and `@serfab/reference-app-ns` — all clean. `@serfab/cadre-core` builds, and `BearerTokenError`'s private field downlevels to a `WeakMap` at the package's ES2020 target, so no runtime needs native private-field support.
- Integration scenarios that drive the real mint and the abort path through the harness: `strand-formation-e2e` (22 tests, 67 s, including both Phase 6 provisioning-abort cases), then `strand-formation-concurrent-redemption`, `strand-formation-cross-party-seed` and `app-joins-cadre-by-invitation` together (6 tests, 124 s). All pass.

No sibling repository was built, installed into or edited.

## End
