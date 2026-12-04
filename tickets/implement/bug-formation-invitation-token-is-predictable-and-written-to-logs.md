description: The secret code inside an invitation to share a database is produced by a random-number source that is not meant for secrets, and it is printed into diagnostic logs and error messages, so someone other than the invited person could obtain it and join in their place. Mint it from the platform's cryptographic random source instead, and print only a short non-reversible tag of it.
architecture: docs/strands/formation.md#formation-invitations
files: packages/cadre-core/src/strand-solicitation.ts, packages/cadre-core/src/formation-token.ts, packages/cadre-core/src/control-database.ts, packages/cadre-core/src/strand-formation-manager.ts, packages/cadre-core/src/strand-formation-protocol.ts, packages/cadre-core/src/control-formation-recorder.ts, packages/cadre-core/src/formation-approval.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/strand-id.ts, packages/cadre-core/src/control-retry.ts, packages/cadre-core/src/relay-reservation.ts, packages/cadre-core/src/pending-join-runner.ts, packages/reference-app-rn/src/uuid.ts, packages/integration-tests/src/harness/test-network.ts, packages/cadre-core/test/strand-solicitation.spec.ts, eslint.config.mjs, docs/strands/formation.md
difficulty: medium
repro: verified
----

# The formation invitation token is predictable and is written to logs

## What was reproduced

Against the built `packages/cadre-core/dist` on 2026-12-03:

```
token: invite-1796346139051-dsm9p8fve (len 30)
token: invite-1796346139052-zy1rv7nmj (len 30)
token: invite-1796346139052-61meujk6m (len 30)
Cannot record formation usage for token invite-1764700000000-abcdefghi: host strand strand-x is not present
Formation redemption for token invite-1764700000000-abcdefghi was aborted before its write was issued
Invitation invite-1764700000000-abcdefghi is exhausted: 1 of 1 use(s) already recorded
```

and, with `DEBUG='sereus:cadre:*'`:

```
sereus:cadre:solicitation Registered minted invitation invite-1796346149532-v6wssbvpx (expires 1796346209532)
sereus:cadre:solicitation Created open invitation: invite-1796346149532-v6wssbvpx (expires 2026-12-04T01:03:29.532Z)
```

So both halves of the original report hold: the token is the mint time in milliseconds plus nine base-36 characters of `Math.random` output (about 46 bits, from a generator the language specification does not require to be unpredictable), and the whole token reaches debug lines and thrown error messages while it is still live.

The token is the only credential in a formation exchange — a holder of a live one is admitted to the strand, and for a closed strand receives its read secret and a single-use membership invitation. `docs/strands/formation.md` → "Limits and accepted tradeoffs" already records that as a known weakness; this ticket closes it.

## Expected behaviour

- A token is minted from the platform's cryptographic random source, carries at least 128 bits, and contains no clock value.
- No debug line and no error message contains a whole token. A short non-reversible tag is enough to correlate the lines of one formation session.
- Nothing in the first-party sources reaches for `Math.random` without saying, at the site, why unpredictability does not matter there.

## Arm 1 — mint the token from the cryptographic generator

`StrandSolicitationService.createOpenInvitation` (`strand-solicitation.ts:449`) is the only place a token is minted in shipping code. Replace the expression with a call to a new `mintFormationToken()`, and give that function a home in `formation-token.ts`, which already owns the formation-token concepts (`FormationTokenRead`, `classifyTokenRead`, `isInviteExpired`) and is already re-exported from the package entry.

Shape: `invite-` plus `randomBytes(128, 'base64url')` from `@optimystic/quereus-plugin-crypto` — the same generator `mintStrandId` uses, and the only one available on Node.js, the browser and React Native alike (React Native gets it through the `crypto.getRandomValues` polyfill the kit already requires; see `docs/platforms/react-native.md`). That is 22 characters, so the token is 29 characters against today's 30 and the encoded invitation does not grow — which matters because invitations are already at the edge of what fits a QR code. Hex (`randomBytes(128, 'hex')`, 32 characters) is an acceptable alternative if a hex token reads better in logs; nothing parses the token's shape.

Keep the `invite-` prefix: it is self-describing, and `packages/cadre-core/test/strand-solicitation.spec.ts` asserts it.

`packages/integration-tests/src/harness/test-network.ts:122` carries a copy of the same expression for the tokens its scenarios redeem. Point it at `mintFormationToken` imported from `@serfab/cadre-core`, so the harness exercises the real mint rather than a divergent copy. The harness's strand ids on line 83 are test identifiers, not secrets, and `mintStrandId` is not exported from the package entry — leave them alone.

## Arm 2 — print a tag, never the token

Add a tag helper and use it everywhere a token currently reaches a log line or a message. `control-database.ts` already derives the right value: `pendingJoinId(token)` is the base64url SHA-256 digest of the token, and it is the `JoinRequest.Id` primary key precisely so the bearer token never reaches a `Revocation` tombstone.

Suggested shape — a new leaf module `packages/cadre-core/src/secret-tag.ts`, importing only `digest` from the crypto plugin:

```ts
/** Full non-reversible digest of a bearer secret. */
export function secretDigest(value: string): string;
/** First 8 characters of {@link secretDigest} — enough to correlate the lines of one session. */
export function secretTag(value: string): string;
```

Re-express `pendingJoinId` as a call to `secretDigest` so there is one digest rule, and say in `secretTag`'s comment that the tag is a prefix of the `JoinRequest.Id` of the same invitation — that is what lets an operator line a debug log up against the row.

### The sites

Debug lines, 22 of them. Replace the token argument with its tag and say `tag=` rather than `token=` so a reader is not misled:

- `strand-solicitation.ts`: 367, 453, 472, 557
- `strand-formation-manager.ts`: 315, 419, 480, 527, 540, 560, 628, 634
- `strand-formation-protocol.ts`: 697 (`contact.token`)
- `control-formation-recorder.ts`: 243, 356
- `formation-approval.ts`: 586 (`request.token`)
- `control-database.ts`: 4876, 4879, 5002, 5042, 5134
- `cadre-node.ts`: 7639

Messages built inline:

- `strand-formation-manager.ts:572` — the wiring-fault `Error` in `requireRead`.
- `control-formation-recorder.ts:130` — the `malformed` `FormationApprovalError` raised when an approval signature does not verify.
- `cadre-node.ts:7635` — the action text handed to `requireOwnerSigner`, which becomes `Cannot publish formation invite <token>: the owner signer is not initialized`.

Error classes in `control-database.ts`. Each keeps its `readonly token` field — nothing reads it today, only `instanceof` checks, but it is the right thing for a caller to have — and builds its `message` from the tag instead:

- `MissingHostStrandError` (line 79)
- `FormationAbortedError` (line 103)
- `InvitationExhaustedError` (line 136)

`InvitationExhaustedError` is shared: `redeemCadreInvite`, `redeemOwnerGrant` and the cadre-invite and owner-grant protocols raise it over a `CadreInvite.Key` / `OwnerGrant.Key`, which are public keys and not secrets. Tagging those messages too costs a little direct greppability and nothing in secrecy — the protocols log the key in full on the adjacent line (`cadre-invite-protocol.ts:631`) — and it keeps one rule in one place. Take that unless it reads badly, in which case give the class a second constructor argument for the display text and leave the two public-key paths printing their key.

Not a problem, so that nobody chases it: the approval hook receives the token in a POST JSON body, never in the URL, so it does not land in an approver's HTTP access log.

## Arm 3 — stop the class coming back

### `Math.random` in first-party source

Add a `MATH_RANDOM_GUARD` selector set to `eslint.config.mjs`, flagging `CallExpression[callee.object.name='Math'][callee.property.name='random']`, with a message that names `randomBytes` from `@optimystic/quereus-plugin-crypto` as the generator for anything that has to be unguessable and says to disable the line with a reason where it does not. Follow the file's existing pattern: a flat-config entry that sets `no-restricted-syntax` replaces the rule's options for the files it matches, so the new set has to be added to every scope entry that should keep it and to the exemption entries.

Scope it to `packages/*/src` **except** `packages/integration-tests/**`. The integration suite ships nothing and its dozen `Math.random` calls are all test identifiers and sleep jitter; annotating them would bury the guard's signal under noise. Say so in the comment above the scope list, the way the file's other scope constants explain their own edges.

Five sites in scope keep `Math.random` and need an `// eslint-disable-next-line no-restricted-syntax -- <reason>` directive, in the style `LINK_DEADLINE_GUARD` already established (`reportUnusedDisableDirectives` is `error`, so a directive left behind on a converted site fails the gate):

- `control-retry.ts:397` — retry backoff jitter.
- `relay-reservation.ts:962` — reservation refresh jitter.
- `pending-join-runner.ts:278` — the default for the injectable `random`, used only for retry jitter (line 694).
- `strand-id.ts:45` — `mintPlaceholderStrandId`, which mints the structural placeholder ids for the no-node fallbacks. Its own comment already says it is not unguessable and must never be used where `mintStrandId`'s unpredictability is load-bearing. That fallback path is what `debt-form-strand-nodeless-placeholder` proposes to remove; this ticket leaves it in place.
- `reference-app-rn/src/uuid.ts:13` — demo chat-message ids in the reference app, documented as collision-avoidance only.

### Token in a log line

A second selector set, scoped to cadre-core's source, would stop a new log line reintroducing the leak. Starting shape:

- `CallExpression[callee.name='log'] > :matches(Identifier[name='token'], MemberExpression[property.name='token'])` — a token passed straight to a debug line.
- The same matcher inside a template literal under a `new …Error(…)` or a `super(…)` call — a token interpolated into a message.

Message: pass `secretTag(token)`; the whole token is a bearer credential and must not reach a log or a thrown message.

This is the rung that retires the class rather than the instance, so try it. If the selectors cannot be made to hold without false positives, drop this half, fix the listed sites, and leave a `NOTE:` at the top of `secret-tag.ts` recording that nothing mechanical keeps new log lines honest — then say in the review handoff which it was. Do not weaken the `Math.random` guard for it; that one stands on its own.

## Tests

Two, both at the lowest layer that reproduces the defect. No test over the debug lines themselves: twenty-two assertions against log wording would cost more to maintain than the lint guard above and would pin the wording rather than the property.

- Extend the existing `createOpenInvitation` case in `packages/cadre-core/test/strand-solicitation.spec.ts`: the token matches the minted shape, carries no 13-digit clock value, and two mints differ. This is the reproduction of arm 1.
- One case for arm 2: the messages of `MissingHostStrandError`, `FormationAbortedError` and `InvitationExhaustedError` do not contain the token they were given, and do contain its tag. Thrown messages travel into an app's error reporting and onto screens, which is what makes this worth pinning rather than left to review.

## Documentation

Rewrite the first bullet of `docs/strands/formation.md` → "Limits and accepted tradeoffs". The part that survives is that the token is a bearer credential: a joiner signs its consent with a key it made for the purpose, so whoever presents a token that has a row is admitted unless a disclosure validator or an approval hook refuses, and for a closed strand receives a membership invitation. The sentence about the clock and `Math.random` goes, and so does the prediction warning; keep the advice to send invitations over a trusted channel and bound them with `totalUses` and an expiry.

**The document has 70 words of headroom** (5,930 prose words against the 6,000-word budget `yarn check:docs` enforces; fenced code does not count). The bullet being replaced is 100 words, so a shorter replacement gains room — but check `yarn check:docs` before handing off, and keep the list item under the 120-word block budget.

One fact belongs in the document and is not there yet: that the token is minted from the cryptographic random source and is never logged. Put it in "Formation invitations", one sentence on the envelope bullet, not a new section.

A related fact this ticket does **not** change, already recorded in the same limits section's spirit and worth leaving alone: the token is stored in clear as the `FormationInvite` primary key, which replicates to every machine of the inviting party, hosted machines included. Making a formation invitation a key pair whose private half never enters the database — the way `CadreInvite` works — is a protocol change and is not in scope here.

## TODO

Phase 1 — mint

- Add `mintFormationToken()` to `packages/cadre-core/src/formation-token.ts`, using `randomBytes(128, 'base64url')`, with a comment saying why the generator matters and citing `docs/strands/formation.md → "Formation invitations"`.
- Export it from the package entry alongside the rest of `formation-token.ts`.
- Call it from `StrandSolicitationService.createOpenInvitation`.
- Point `packages/integration-tests/src/harness/test-network.ts`'s `createInvitation` at it.

Phase 2 — redaction

- Add `packages/cadre-core/src/secret-tag.ts` with `secretDigest` and `secretTag`.
- Re-express `control-database.pendingJoinId` through `secretDigest`.
- Convert the three error-class messages, the three inline message sites, and all 22 debug lines listed above.
- Re-read the files for any token-bearing line the inventory missed: `grep -n "token" <file> | grep -E "log\(|throw new|super\("` over each file in `files:` is what produced the list.

Phase 3 — guards

- Add `MATH_RANDOM_GUARD` to `eslint.config.mjs`, scoped as described, repeated across every scope and exemption entry that should keep it.
- Add the five disable directives with reasons.
- Attempt the token-in-a-log-line guard; if it cannot be made clean, record that as a `NOTE:` in `secret-tag.ts` and say so in the handoff.

Phase 4 — tests, docs, validation

- Extend the `createOpenInvitation` spec case; add the error-message redaction case.
- Rewrite the limits bullet and add the one-sentence statement under "Formation invitations".
- `yarn workspace @serfab/cadre-core test`, `yarn lint` (which runs `check-docs`), and a typecheck of the touched packages. The integration suite is not expected to need changes beyond the harness import, but run the formation scenarios if they are inside the ten-minute budget; if they are not, say so in the handoff rather than letting a run be killed.
