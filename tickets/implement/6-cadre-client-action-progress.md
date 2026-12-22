description: Give apps built on the client library one ready-made way to show "safe to close" for anything in progress, starting with what chat needs most: settings (including those kept in extensions) and newly created workspaces.
prereq: extension-writes-reported-as-actions, strand-founding-reported-as-an-action
architecture: docs/cadre/cadre-client.md
files: packages/cadre-client/src/notifier-model.ts, packages/cadre-client/src/notifier.ts (`NotifierStatus`), packages/cadre-client/src/model.ts, packages/cadre-client/src/sereus/client.ts (`changes`), packages/cadre-client/src/stores.ts, packages/cadre-client/src/store.ts, packages/cadre-client/src/loader.ts, packages/cadre-client/README.md, docs/cadre/cadre-client.md, docs/cadre/notifier.md, packages/reference-app-rn, packages/reference-app-web, packages/reference-app-ns
----

# cadre-client: action progress for apps

cadre-core now keeps a stored `ActionProgress` per action, an `action:progress` event, `whenActionReaches`, and per-commit `control:commit-durability` / `control:commit-held` events. cadre-client exposes them in its platform-neutral way.

## Model and stores

- **The `actions` model:** `actions.get(id)`, `actions.list(filter)` and `actions.forSubject(kind, subject)`. All are synchronous over a cache filled from `listActionProgress()` at attach and kept current by `action:progress`. Add a `changes.actions(onChange)` channel beside `invitations`, `cadre` and the others.
- **Stores:**
  - `actionProgressStore(view, id): Readable<ActionProgress | undefined>`
  - `unfinishedActionsStore(view): Readable<ActionProgress[]>`. This one is for a single "something is still reaching your machines" indicator.
  - `settingsSavedStore(view, extensionId?): Readable<boolean>`. With no id it reads the standing `control-writes` record; with an id, that extension's `extension-writes:<id>` record. It is chat's "saved, reaching your machines" mark.
  - The notifier model's status reads its extension's record through the same code. This supersedes PR #93's `NotifierStatus.saving`. If #93 has merged by then, re-implement `saving` over the record and remove `NotifierBackend.whenSaved`.

## Invitations and added machines

Not here. `invitation-reported-as-an-action` moves the invitation readiness helper onto its action, and `machine-added-reported-as-an-action` carries the claim's result to the app, each in its own cadre-client part. This ticket ships first so chat gets settings and founding marks without waiting for those.

## Reference apps

- Add one "not yet on your machines" marker to each app's strand list for a `strand-founding` action that has not finished.
- Use the shared stores. Do not write per-app logic.
- NativeScript: if its stores are still ephemeral, the marker resets on restart there. Note it in the handoff.

## Edge cases & interactions

- **No node attached yet.** Stores read `undefined` or empty, as the current `waiting` default does, and fill when the node attaches.
- **The node restarts under the client.** Reload the cache from `listActionProgress()` on reattach. Do not replay events.

## Tests

One spec over the actions model with a fake node: the cache loads at attach, follows `action:progress`, and reloads on reattach. `settingsSavedStore` with and without an extension id. No store tests beyond that; the store contract is shared code.

## Docs

Add a short "## Showing progress" section to `docs/cadre/cadre-client.md` for the new stores, and a line in `docs/cadre/notifier.md` where it describes saving. Update the README's entry points.

## TODO

- The actions model, the changes channel, the three stores.
- Notifier status over its extension's record.
- Reference apps: the founding marker.
- Tests, docs, README; lint, build, tests.

## Note from `extension-writes-reported-as-actions`

- An extension has no `extension-writes:<id>` record until it is first opened on the device, and after an uninstall the record has `outcome: 'abandoned'`. Neither means "saved".
- A `write-failed` gap stays, on that record and on `control-writes`, until the app calls `handle.offline.acknowledge(transactionId)`. A settings mark built on either record never reads saved again if nothing does, so a failed write needs its own message and that call.
- `control-writes` can read `pursuing: true` while an extension's queue waits for the party's machines. For one feature's mark, read `pursuing` from the extension's own record.
