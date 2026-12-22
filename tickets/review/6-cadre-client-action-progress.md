description: Apps built on the client library now have ready-made signals for "safe to close": whether settings have reached the person's other machines, whether a new workspace has, and a list of everything still on its way. Check that they are right and complete.
prereq: extension-writes-reported-as-actions, strand-founding-reported-as-an-action
architecture: docs/cadre/cadre-client.md
files: packages/cadre-client/src/actions.ts, packages/cadre-client/src/sereus/actions.ts, packages/cadre-client/src/stores.ts, packages/cadre-client/src/sereus/client.ts, packages/cadre-client/src/notifier.ts, packages/cadre-client/src/notifier-model.ts, packages/cadre-client/src/sereus/notifier-backend.ts, packages/cadre-client/test/sereus/actions.spec.ts, packages/cadre-client/test/notifier.spec.ts, packages/cadre-client/test/sereus/notifier-backend.spec.ts, packages/cadre-core/src/action-progress.ts, packages/reference-app-rn/app/settings.tsx, packages/reference-app-rn/src/cadre-phone.ts, packages/reference-app-web/src/Diagnostics.svelte, packages/reference-app-web/src/lib/cadre-web.ts, packages/reference-app-ns/src/cadre-vm.ts, packages/reference-app-ns/src/cadre-phone.ts, docs/cadre/cadre-client.md, docs/cadre/notifier.md, docs/platforms/reference-apps.md
----

# cadre-client: action progress for apps

cadre-core keeps one stored record (`ActionProgress`) for each thing an app asked for, saying how far it has got toward the party's other machines. cadre-client now exposes those records to screens.

## What was built

**The model** (`src/actions.ts` for the types, `src/sereus/actions.ts` over a node). `client.actions.get(id)`, `.list(filter)`, `.forSubject(kind, subject)`, all synchronous over a cache, and `client.changes.actions(onChange)`.

- One `reload()` answers every signal by reading the node's whole list again: `action:progress`, `control:connected`, `cadre:removed`, and the host's reachability change, which is how an edge host says its node came up. Event payloads are not used, so nothing is replayed.
- No change is announced when every record is the same object as before.
- While no node runs, the last records stay. A new node's records replace them all. Once an owner has removed this device they are dropped, because the edge node deletes that party's data.
- `list` uses cadre-core's own filter rule, now exported as `matchesActionFilter`.

**The stores** (`src/stores.ts`): `actionProgressStore`, `unfinishedActionsStore`, `settingsSavedStore`. They and the existing `invitationReadinessStore` share one internal helper, `live`. Two small pure helpers are exported as well: `writesHeld(record)` (true, false, or null for "nothing says") and `subjectsOf(actions, kind)`.

**Notifier status.** `NotifierStatus` gained `saving` and `saveFailed`.

- `saving` reads the `extension-writes:notifier` record through `writesHeld`, but only while a registration change made on this device is on its way (a flag kept in the notifier's saved state). Without that condition the presence mark, written to the same extension every 2 minutes, would show as a settings change each time.
- `saveFailed` is an addition to the ticket. Its note says a refused write needs its own message and an `acknowledge` call. Only the notifier backend holds that extension's handle, so an app would normally do neither, and one refused write would have kept `control-writes` from ever reading saved. The backend now logs and acknowledges each refused write, and tells the model when it may have been a registration.

**Reference apps.** Each builds one client over its edge node and marks a strand "not yet on your machines" while its founding is unfinished: Settings on React Native and NativeScript, Diagnostics in the browser. Each app now depends on `@serfab/cadre-client` (three lines in `yarn.lock`) and lists it in its stale-build targets.

**Docs.** "Showing progress" in `docs/cadre/cadre-client.md`, a paragraph on saving in `docs/cadre/notifier.md`, the marker in `docs/platforms/reference-apps.md`, and the README and ADOPTING entry points.

## Tests added

- `test/sereus/actions.spec.ts`: the cache is empty before a node, loads at attach and follows `action:progress`; it stays while the node is down and is replaced by the next node's; it empties after a removal. `settingsSavedStore` with and without an extension id, including "never opened here" and "uninstalled" reading false.
- `test/notifier.spec.ts`, one test: `saving` follows the record only after a change made here, a presence mark alone does not show, and a refused change reads `saveFailed` until it is made again.
- `test/sereus/notifier-backend.spec.ts`, one test: each refused write is acknowledged once, including one refused while no handle was open; a refused presence mark is not reported as a change.

The last two go beyond the one spec the ticket asked for. They cover branching added for `saving` and `saveFailed`; cut either if it does not pass the bar.

## Validation run

- `yarn eslint .`, `check:docs`, `check:dep-ranges`, the stale-build guard wiring check and both typecheck-coverage checks: clean.
- Typecheck: cadre-core, cadre-client, cadre-rn and the three apps, plus `check:svelte`: clean.
- Tests: cadre-client in full before the last backend spec was added, then the two notifier specs again; cadre-rn and all three apps in full; in cadre-core only `action-progress.spec.ts`, since its one change moved the filter into a function. All pass.
- Bundles: `test:bundle` for React Native and NativeScript, and the browser build. All compile.

**Not run:** the rest of cadre-core's suite, `integration-tests`, and anything on a device or in a live browser. No test renders the marker with an unfinished founding; the apps' suites only show nothing else broke.

## Known gaps

- **The NativeScript marker never shows today.** That app creates strands with `addStrand` and never calls `foundStrand`, so no founding is recorded there (`bug-reference-app-ns-created-strand-is-never-published`). It will work once that is fixed. Its stores are SQLite and so durable: the marker would survive a restart, contrary to what the ticket allowed for.
- **The browser's open chat strand never carries the marker**, for the same reason. Its closed strands, made for an invitation, do.
- **The cadre-wide mark and the unfinished list can turn for a moment** when the node writes its own address record or the notifier its presence mark. This is documented, not smoothed over in the stores.
- **A record dropped with no event** (by its 7-day retention or by `dismissAction`) leaves the cache only at the next change. Such a record has ended, so none of the three "still on its way" answers is affected.
- **PR #93 is still open.** It adds `NotifierStatus.saving` through `NotifierBackend.whenSaved`, which this replaces. Nothing from it is in the tree, and it should be closed rather than merged.
- `matchesActionFilter` is not listed in `docs/api.md`, which is close to its size limit.

## Worth a close look

- Ordering in `notifier-model.ts` (`changeMoved`, `keep`): a refused write is reported and then acknowledged, after which the record reads held. The state is read and replaced with no wait in between, so the later "held" cannot erase "refused".
- `isPresenceMark` compares against the literal table name `notifier.Seen`. A write restored after a restart may name no table; it is then reported as a possible registration, and the model ignores it unless a change is on its way.
