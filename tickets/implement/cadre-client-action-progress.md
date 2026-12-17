description: Give apps built on the client library one ready-made way to show "safe to close" for anything in progress (a new workspace, an invitation, a newly added machine, settings), and move the existing invitation indicator onto it.
prereq: machine-added-reported-as-an-action
architecture: docs/cadre/cadre-client.md
files: packages/cadre-client/src/sereus/invitations.ts (`createInvitations`, the per-token probe cache to delete), packages/cadre-client/src/model.ts (`InvitationReadiness`, `InvitationsModel`, `CadreResult`), packages/cadre-client/src/sereus/client.ts (`changes`, `claimNode` returning void, the add-machine flow), packages/cadre-client/src/stores.ts (`invitationReadinessStore`), packages/cadre-client/src/store.ts, packages/cadre-client/src/loader.ts, packages/cadre-client/README.md, docs/cadre/cadre-client.md, packages/reference-app-rn, packages/reference-app-web, packages/reference-app-ns
----

# cadre-client: action progress for apps

cadre-core now keeps a stored `ActionProgress` per action, an `action:progress` event, `whenActionReaches`, and per-commit `control:commit-durability` / `control:commit-held` events. cadre-client exposes them in its platform-neutral way and drops the polling it does itself.

## Model and stores

- **The `actions` model:** `actions.get(id)`, `actions.list(filter)` and `actions.forSubject(kind, subject)`. All are synchronous over a cache filled from `listActionProgress()` at attach and kept current by `action:progress`. Add a `changes.actions(onChange)` channel beside `invitations`, `cadre` and the others.
- **Stores:**
  - `actionProgressStore(view, id): Readable<ActionProgress | undefined>`
  - `unfinishedActionsStore(view): Readable<ActionProgress[]>`. This one is for a single "something is still reaching your machines" indicator.
  - `settingsSavedStore(view): Readable<boolean>` over the standing `control-writes` record. It is chat's "saved, reaching your machines" mark.

## Invitations move onto it

Delete the per-token readiness probe cache in `invitations.ts` (the cadre-core tracker now probes, and stores the answer). `readiness(token)` maps the invitation action found by `invitationActionId`. Keep the `InvitationReadiness` shape chat already uses, mapped from the action:

| action | `InvitationReadiness.state` |
|---|---|
| `reached === 'answerable'` | `ready` |
| outcome `expired`, reason `spent` | `spent` |
| gap `no-other-machine` | `no-cadron` |
| otherwise | `waiting`, `missing` = the gap names, deduplicated |

The "any answer but `waiting` is final for the session" rule goes away. The stored record is the answer, and it can only move forward. Fix the doc's "five things", which should say seven now.

## Adding machines

`client.claimNode` returns `CadreResult<{ actionId; holdsControlDatabase }>` instead of void, so the app can show the claimed machine's progress. The add-machine flow (seed) returns its `actionId` too.

## Reference apps

- Each reference app's invitation indicator keeps working through the store.
- Add one "not yet on your machines" marker to each app's strand list for a `strand-founding` action that has not finished.
- Use the shared stores. Do not write per-app logic.
- NativeScript: if its stores are still ephemeral, the marker resets on restart there. Note it in the handoff.

## Edge cases & interactions

- **No node attached yet.** Stores read `undefined` or empty, as the current `waiting` default does, and fill when the node attaches.
- **The node restarts under the client.** Reload the cache from `listActionProgress()` on reattach. Do not replay events.
- **An invitation token with no action** (published by another machine of the cadre). `readiness` reads `waiting` with no gaps, and that machine's own tracker owns the answer. Say so in the doc. A one-shot `readInvitationReadiness` call stays available for a fresh look.

## Tests

The client's existing invitation-readiness tests are rewritten against the mapping table, one case per row, with a fake node emitting `action:progress`. No store tests beyond that; the store contract is shared code.

## Docs

`docs/cadre/cadre-client.md` → "### Ready to hand out" is rewritten as a link to the cadre-core doc plus the mapping table. Add a short "## Showing progress" section for the new stores. Update the README's entry points and "### Invitations".

## TODO

- The actions model, the changes channel, the three stores.
- Rewrite invitation readiness over the action; delete the probe cache.
- `claimNode` and the add-machine result carry `actionId`.
- Reference apps: the indicator still works; the founding marker.
- Tests, docs, README; lint, build, tests.
