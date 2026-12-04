description: The shared app helper now asks the library whether an invitation is ready to hand out, instead of watching a signal that was wrong in both directions, and says what the other machines are still missing while it is not.
architecture: docs/strands/formation.md#which-machines-an-invitation-names
files: packages/cadre-client/src/sereus/invitations.ts, packages/cadre-client/src/model.ts, packages/cadre-client/src/stores.ts, packages/cadre-client/src/sereus/client.ts, packages/cadre-client/test/sereus/client.spec.ts, packages/cadre-client/test/standalone.spec.ts, packages/cadre-client/examples/react-native/InvitationPanel.tsx, packages/cadre-client/examples/svelte/InvitationPanel.svelte, packages/cadre-client/ADOPTING.md, packages/cadre-client/README.md, docs/cadre/cadre-client.md, packages/integration-tests/src/scenarios/closed-join-through-inviters-always-on.integration.ts, .release-notes.pending.md
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E8**, the client half. The core half landed as `an-invitation-reports-whether-another-machine-can-answer-it`; this was its first caller.

# What landed

`@serfab/cadre-client`'s invitation readiness comes from `CadreNode.readInvitationReadiness` — cadre-core's live probe of each machine the invitation names — instead of from a commit of the strand being held elsewhere. The old inference, its two event listeners and the module's `WORKAROUND` line are gone.

Two breaking changes to the client's model, both recorded in `.release-notes.pending.md`:

- `invitations.readiness(token)` takes the **encoded invitation** rather than a strand id, because half of what the probe answers is whether that one invitation's record has reached the machine that would answer it. It returns `{ state, missing }` rather than one word: `ready`, `waiting` (with cadre-core's gap names, so a screen can say what it is waiting for), `no-cadron` (the invitation names no machine but this device) or `spent`.
- `invitationReadinessStore(client, token)` takes the token too, and the `newStrand` option is gone from both.

A synchronous getter answers the asynchronous probe from a cache per token: the first read starts the probe and answers `waiting`, the change signal fires when an answer lands, and while an answer stays `waiting` the probe repeats on cadre-core's own ladder (`nextFormationReadyPoll`, 2 s doubling to 15 s) — only while something is subscribed, with a read carrying the ladder on when its gap has elapsed. Any other answer is final for the session. `InvitationReadiness` changed from a string union to an interface, and `model.ts` re-exports cadre-core's `FormationReadinessGap` through a type-only import so a screen can label the gaps without loading the stack.

# Review findings

Reviewed the implement diff (`ticket(implement): the-app-helper-asks-the-library-whether-an-invitation-is-ready`) against cadre-core's `readInvitationReadiness`, `formationReadinessReport` and `nextFormationReadyPoll`, read every file the change touched and the ones it should have, and ran the build, the typecheck, the package's tests and `yarn lint`.

## Found and fixed in this pass

- **`control:connected` discarded settled answers, so `ready` flickered back to `waiting`.** The handler cleared the whole cache, copying what the `serving` counts it replaced did — but those counts had no settled state, while `ready`, `spent` and `no-cadron` are final here. On a cadron connecting, a screen already telling the person they may close the app read `waiting` again until the re-probe landed, and the re-probe was needless: `spent` is permanent and `no-cadron` is the invitation's own bootstrap list, which does not grow after minting. Replaced with `restartLadders()`, which puts only the still-waiting tokens back at the foot of the ladder. Pinned by the one test added (below), which fails on the old line.
- **The scheduled re-ask could not be cancelled, and outlived the last listener.** `ladder` used one `pending` flag for both "a probe is in flight" and "a re-ask is scheduled", and never kept the timer handle — so the timer always fired, up to fifteen seconds after the last subscriber went away, and under Node held the event loop open for that long. Every other `setTimeout` in `packages/cadre-client/src/` is paired with a `clearTimeout` on teardown; cadre-core's own ladder uses a timer that never holds a process open. Split `pending` into `asking` and `timer`, added `unschedule`, and cancel every scheduled ask when the listener set empties. This also makes the module's stated rule ("scheduled only while something is watching") true rather than half-true: a read in that window can now ask at once instead of seeing a stale `pending`.
- **The integration scenario's header was false.** `closed-join-through-inviters-always-on.integration.ts` still said "There is no readiness signal for an invitation in cadre-core, so this is what an app shows as 'ready to hand out' today (`@serfab/cadre-client`'s `invitationReadinessStore`)". Both halves stopped being true when the core ticket and this one landed. Rewritten to say the step keeps the old inference deliberately, because measuring it wrong in both directions is what the file is for, and to name what an app reads instead.
- **The examples attributed the whole gap union to one machine.** `missing` is the union over every machine the invitation names (cadre-core keeps the per-machine list precisely because two machines can lack different things), but both example panels rendered it as `Waiting for your machine: it has not been told about the conversation yet; it is not running the conversation yet` — which misreports two machines' separate gaps as one machine's. Reworded the five gap strings as subjectless steps and the lead-in as "Still needed on the machines it names: …", which reads correctly for one machine or several, and made the `waiting` label plural-safe. `ADOPTING.md`'s guidance was carrying the same singular phrasing and now says the union is a union.

## Checked and found correct

- **The mapping from a report to the record.** `spent` before `answerable` matches cadre-core's own `reportsSpent` rule (one machine holding the row and reading it dead settles it); `no-cadron` is right because `readInvitationReadiness` derives its machine list from `invitation.bootstrap`, not from the control database, so an empty non-self list cannot be a premature answer; treating `no-cadron` as settled follows from the same fact. "Every other machine unreachable" falls out as `waiting` with an empty `missing` — no branch of its own, so nothing to test separately.
- **The `standalone.spec.ts` guard change**, which the handoff asked to be looked at. The rewrite from "mentions `@serfab/`" to "loads `@serfab/`" is sound: a type-only import is erased, so the guard's stated purpose holds, and the regex rejects value imports, value re-exports, bare `import '…'`, `import * as`, inline `{ type X }` and multi-line forms while passing `import type` / `export type`. Confirmed in the built output — `dist/model.js` contains no `@serfab` reference at all. The alternative the handoff offered (restating the five gap names in `model.ts`) is worse: the guard now checks the thing it is actually for.
- **No stale callers anywhere.** Grepped the whole tree for `invitationReadinessStore`, `invitations.readiness`, `InvitationReadiness` and `newStrand`: the three reference apps never used readiness, and nothing outside the diff passes the old signature.
- **`docs/cadre/cadre-client.md`.** The rewritten "Ready to hand out" section is accurate and the accepted-tradeoff item this change resolves was correctly removed. Added one sentence for the behaviour the first fix above settles: an answer other than `waiting` is final for the session and a cadron connecting does not reset it.
- **File size and decomposition.** `invitations.ts` is 359 lines after this pass, with each step of the ladder a named function rather than a commented block; no gate applies to source files, and the readiness cache shares `listeners`/`changed` with the preferences half, so extracting it would add a seam for no present gain. Worth revisiting only if the module grows a fourth concern.

## Considered and left as it is

- **The client re-implements cadre-core's poll loop.** `awaitFormationReadiness` already walks `nextFormationReadyPoll`, but it resolves once and surfaces no intermediate report, so a synchronous getter that must show changing `missing` detail cannot use it. The duplication is the cadence constant only, which is imported rather than copied. `reportsSpent` is likewise restated here because cadre-core does not export it — one line, with cadre-core's rule cited at the site.
- **A failed probe is re-asked on the next read rather than on a backoff.** This is what the ticket specified ("a failed background read forgets its cache and retries on the next ask") and a test pins it. Recorded as a tripwire instead of changed, because the alternative — keeping the entry and carrying `asks` on — would fail that test and the current behaviour is bounded in practice by how often the change signal fires.
- **The gap union itself.** Flattening the per-machine list into one set is what the ticket asked for and what an invitation screen can render; the per-machine detail is still available from cadre-core directly. The examples now phrase it honestly, which was the actual defect.

## Tripwires parked (no tickets filed)

Nothing in this pass met the filing bar — every finding was either fixed here or is conditional. `NOTE:` comments added at the exact sites:

- `invitations.ts`, at the cache: an entry is never evicted, so a session holds one small object per token read; `rebootstrap` mints a new token per address toggled. Evict by last read if an app ever reads readiness for tokens it mints in a loop. (Joins the pre-existing note there about one ladder per token.)
- `invitations.ts`, at `askReadiness`: no overall timeout. cadre-core bounds each dial it makes; the one unbounded leg is its read of this machine's own control database, and a probe that never settled would leave the token reading `waiting` with its ladder stopped.
- `invitations.ts`, at the error path: forgetting the entry also drops the ladder's backoff, so a persistently throwing probe warns once per read.
- `invitations.ts`, at the `readiness` getter: with no node the question is dropped rather than queued, so a store built while the node is stopped reads `waiting` until something else fires the change signal. Harmless as apps use it — a token exists only because a running node minted it.
- The integration scenario, at its step 2: nothing exercises `readInvitationReadiness` end to end, so the probe an app now reads has no measurement. If that scenario is ever retimed, take both signals on the same run — the old inference as the baseline and `whenInvitationAnswerable` as the signal under test — rather than swapping one for the other and losing the comparison. Integration scenarios exceed an agent's wall-clock budget, so this is for CI or a human.

# Tests

Four in `test/sereus/client.spec.ts` under "whether an invitation is ready to hand out", against a stub of `readInvitationReadiness`. The package's whole spec file already works over a stand-in node, and the ticket ruled out a scenario (the end-to-end behaviour is PR #74's arm and the core ticket owns the protocol), so this is the established layer rather than a mock chosen for convenience.

Kept the three the implement pass added — each pins a distinct arm of the mapping the ticket named (the empty party to `no-cadron`; a throwing probe never reported as `ready` and asked again; `spent`, the `waiting` + `missing` mapping and the per-token cache key over two tokens) and none restates the implementation. Cut none.

Added one, for the first defect above: *keeps a settled answer when a cadron connects, and asks again for one still waiting*. It also covers `ready`, which the handoff noted had no test of its own. Verified it fails on the pre-fix line (`expected { state: 'waiting' } to deeply equal { state: 'ready' }`) and passes after. Needed a stand-in for `CadreNodeHost.on` in `fakeHost`, which the spec did not have; added as an opt-in `nodeEvents` helper, so every other test keeps the no-op.

Still nothing tests the ladder's timing or the store wiring: glue, and a timing test would buy a flake rather than a guarantee.

# Validation

From a clean tree, after `yarn workspace @serfab/cadre-core build` (its `dist` was stale at HEAD and the client's tests run compiled core):

- `yarn workspace @serfab/cadre-client exec tsc -p tsconfig.typecheck.json --noEmit` — clean.
- `yarn workspace @serfab/cadre-client build` — clean; `dist/model.js` confirmed free of any cadre-core import.
- `yarn workspace @serfab/cadre-client test` — **10 files, 89 passed** (88 after the implement pass, plus the one added here). No pre-existing failures, so `tickets/.pre-existing-error.md` was not written.
- `yarn lint` (ESLint + `check-docs`, 74 Markdown files) — clean.

Both example panels remain inspection-only: `tsconfig.typecheck.json` covers `src` and `test`, so neither is built or typechecked by the package. Read both as text; the Svelte one was already updated by the implement pass to the new signature, which it had to be — it would not have compiled for anyone copying it.
