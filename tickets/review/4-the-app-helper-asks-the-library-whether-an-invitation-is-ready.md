description: The shared app helper now asks the library whether an invitation is ready to hand out, instead of watching a signal that was wrong in both directions, and says what the other machines are still missing while it is not.
architecture: docs/strands/formation.md#which-machines-an-invitation-names
files: packages/cadre-client/src/sereus/invitations.ts, packages/cadre-client/src/model.ts, packages/cadre-client/src/stores.ts, packages/cadre-client/src/sereus/client.ts, packages/cadre-client/test/sereus/client.spec.ts, packages/cadre-client/test/standalone.spec.ts, packages/cadre-client/examples/react-native/InvitationPanel.tsx, packages/cadre-client/examples/svelte/InvitationPanel.svelte, packages/cadre-client/ADOPTING.md, packages/cadre-client/README.md, docs/cadre/cadre-client.md, .release-notes.pending.md
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E8**, the client half. The core half landed as `an-invitation-reports-whether-another-machine-can-answer-it`; this is its first caller.

# What landed

`@serfab/cadre-client`'s invitation readiness now comes from `CadreNode.readInvitationReadiness` — cadre-core's live probe of each machine the invitation names — instead of from a commit of the strand being held elsewhere. The inference, its two event listeners and the module's `WORKAROUND` line are gone.

## The surface, which changes in two breaking ways

`invitations.readiness(token)` takes the **encoded invitation** rather than a strand id, because half of what the probe answers is whether that one invitation's record has reached the machine that would answer it. It returns a record rather than one word:

- `{ state: 'ready', missing: [] }` — another machine can answer a join through it now.
- `{ state: 'waiting', missing: [...] }` — none can yet; `missing` carries cadre-core's gap names (`invitation-record`, `strand-record`, `membership-key`, `strand-runtime`, `strand-database`), each once, in the order the machines reported them, so a screen can say what it is waiting for.
- `{ state: 'no-cadron', missing: [] }` — the invitation names no machine but this device.
- `{ state: 'spent', missing: [] }` — expired or used up.

`invitationReadinessStore(client, token)` takes the token too, and the `newStrand` option is gone from both. `InvitationReadiness` changed from a string union to the interface above.

## How a synchronous getter answers an asynchronous probe

A cache per token, the shape `servingOthers` used to have: the first read for a token starts the probe in the background and answers `waiting`; the change signal fires when an answer lands. Three decisions a reviewer should weigh, each the kind of thing that is cheap to change now:

- **Only `waiting` is re-asked.** `ready`, `spent` and `no-cadron` are treated as final — `no-cadron` included, because the machines probed are the ones the token's bootstrap list names and that list cannot grow after minting.
- **One re-ask cadence, cadre-core's.** While an answer is `waiting`, the probe repeats at `nextFormationReadyPoll` (2 s doubling to 15 s), and only while something is subscribed to `changes.invitations` — an answer nothing listens for has nowhere to go. A read also carries the ladder on when its gap has elapsed, so an app that reads the getter without subscribing still makes progress, and `onChange` resumes a ladder that stopped for want of a listener (so the module does not depend on the order in which the store reads and subscribes). Without a re-ask of some kind a `waiting` answer would never turn `ready`; this is the piece the ticket said least about, so it is the piece most worth a second opinion.
- **The change signal fires only when the answer differs** from the one before, so a ladder asking every two seconds does not re-render a screen that often. `NOT_YET` is one shared object, so the store's `Object.is` check stays quiet before the first answer too.

A probe that throws forgets its cache entry, as the ticket asked: the next read asks again, a failure is never reported as `ready`, and the warning line names no token.

## Two things beyond the ticket's file list

- **`docs/cadre/cadre-client.md`** owned the old mechanism ("Ready to hand out") and carried an accepted-tradeoff item, "Readiness is read from commit durability", that this change resolves. Both are rewritten/removed.
- **The Svelte example panel** called the old signature and would not have compiled for anyone copying it. Updated the same way as the React Native one, which renders the waiting detail as the ticket required.

## One guard test changed — please look at this

`test/standalone.spec.ts` asserted that no file in `src/` (the stack-free entry point) mentions `@serfab/...` at all. `model.ts` now names cadre-core's `FormationReadinessGap` in a type-only import and re-exports it, so a screen can label the gaps without importing cadre-core and the five names are not hand-copied. A type-only import is erased at build time, so the guard's stated purpose — "a screen or a mock can load it without the stack" — still holds; the test now checks what a file *loads* rather than what it mentions, with a regex that still catches value imports, value re-exports, bare `import '…'`, inline `{ type X }` and multi-line imports (checked against all six forms). Verified in the built output: `dist/model.js` has no cadre-core import.

The alternative was to restate the five gap names in `model.ts`, which `model.ts` does do for two cadre-core *constants* (values cannot be type-imported). If a reviewer prefers the duplicate to the guard change, the swap is about ten lines.

# What to test, validate and exercise

## The mapping, which is where a wrong answer would come from

- **A party of one** (`machines: []`, or only the `self` entry) must read `no-cadron`, not `waiting`: the app has to be able to say "stay online until your guest joins" rather than spin. Covered by a test.
- **A spent invitation** must read `spent` even when another machine reports a gap — one machine holding the record and reading it dead settles it, which is also cadre-core's rule. Covered.
- **Two tokens at once** must not cross: the cache is keyed by token. Covered in the same test (one token spent, the other waiting on `strand-record`).
- **A throwing probe** must not become `ready`, and must be asked again. Covered.
- **Every other machine unreachable** reads `waiting` with an empty `missing` — not `no-cadron`. The ticket grouped that case with "the probe failing" ("do not turn a failure into ready", keep asking), so it is a wait rather than a settled answer, and an app tells the two apart by `missing` being empty. Both examples render that as "none of the machines it names has answered: one may be offline". **Not covered by a test** — worth deciding whether the distinction is the one an app wants before it ships.
- **`ready`** (`report.answerable`) has no test of its own; it is one boolean read from the report.

## By inspection only

- Both example panels. Neither is typechecked or built by the package (`tsconfig.typecheck.json` covers `src` and `test`), so "it compiles" is not established for either — read them as text. The React Native one is the place an app-facing reader sees what the states look like.
- The first read happens when the store is *constructed*, not when it is first subscribed, so building a store you never bind starts one probe. Unchanged from before (the old read hit the control database the same way).

## Commands run, from a clean tree

- `yarn workspace @serfab/cadre-core build` — needed first: `dist` was stale at HEAD and the client's tests run compiled core.
- `yarn workspace @serfab/cadre-client exec tsc -p tsconfig.typecheck.json --noEmit` — clean.
- `yarn workspace @serfab/cadre-client build` — clean.
- `yarn workspace @serfab/cadre-client test` — **10 files, 88 passed** (85 before, plus the three added here). No pre-existing failures, so `tickets/.pre-existing-error.md` was not written.
- `yarn lint` (ESLint + `check-docs`, 74 Markdown files) — clean.

# Tests added

Three, all in `test/sereus/client.spec.ts` under "whether an invitation is ready to hand out", against a stub of `readInvitationReadiness` (no scenario — the end-to-end behaviour is PR #74's arm and the core ticket owns the protocol):

- *is settled, not a wait, when the invitation names no machine but this one* — the empty-party mapping to `no-cadron`.
- *never reports a failed probe as ready, and asks again on the next read* — a throwing probe stays `waiting` and its cache entry is forgotten (asserted by the ask count, which is what "forgotten" means here).
- *says spent for a spent invitation, and never reads one token's answer for another* — the `spent` mapping, the `waiting` + `missing` mapping, and the cache key, in one test over two tokens.

Nothing tests the ladder's timing, the change signal, or the store wiring: those are glue, and a timing test would buy a flake rather than a guarantee.

# Known gaps and tripwires

- **Recorded as a `NOTE:`** at the cache in `invitations.ts`: one ladder per token, nothing coalescing two tokens of the same party. Fine for an invitation screen, which shows one; if an app ever shows a list of pending invitations, share one ladder across them.
- **`control:connected` forgets every cached answer**, settled ones included, so a flapping control connection costs a re-probe on the next read of each token shown. Deliberate (a cadron connecting may make a named machine reachable) and the same trigger the old serving counts used.
- **`packages/integration-tests/src/scenarios/closed-join-through-inviters-always-on.integration.ts` still measures the old commit-durability inference** at its "ready to hand out" step and does not exercise this path. That is PR #74's measurement of the defect, left as it is per the ticket's "no scenario"; a reviewer may want to decide whether that step should become `whenInvitationAnswerable`. Integration scenarios exceed an agent's wall-clock budget, so it is for CI or a human either way.
- `servingOthers` and its `serving` cache are deleted: nothing called them once `readiness` stopped. The ticket named them only as the pattern to copy.
