description: Apps built on the client library now have ready-made signals for "safe to close": whether settings have reached the person's other machines, whether a new workspace has, and a list of everything still on its way.
prereq: extension-writes-reported-as-actions, strand-founding-reported-as-an-action
architecture: docs/cadre/cadre-client.md
files: packages/cadre-client/src/actions.ts, packages/cadre-client/src/sereus/actions.ts, packages/cadre-client/src/stores.ts, packages/cadre-client/src/store.ts, packages/cadre-client/src/sereus/client.ts, packages/cadre-client/src/notifier.ts, packages/cadre-client/src/notifier-model.ts, packages/cadre-client/src/sereus/notifier-backend.ts, packages/cadre-client/test/sereus/actions.spec.ts, packages/cadre-client/test/notifier.spec.ts, packages/cadre-client/test/sereus/notifier-backend.spec.ts, packages/cadre-core/src/action-progress.ts, docs/cadre/cadre-client.md, docs/cadre/notifier.md, docs/platforms/reference-apps.md
----

# cadre-client: action progress for apps

cadre-core keeps one stored record (`ActionProgress`) for each thing an app asked for, saying how far it has got toward the party's other machines. cadre-client now exposes those records to screens.

- **The model:** `client.actions.get`, `.list` and `.forSubject`, synchronous over a copy of the node's records, with `client.changes.actions`. Every signal reads the node's whole list again, so nothing is replayed. The last records stay while no node runs, and go once an owner has removed this device.
- **The stores:** `settingsSavedStore`, `actionProgressStore`, `unfinishedActionsStore`, and the helpers `writesHeld` and `subjectsOf`.
- **The notifier:** `NotifierStatus.saving` and `.saveFailed`, read from the `extension-writes:notifier` record while a change made here is on its way. The backend acknowledges its own refused writes.
- **The reference apps:** a strand founded here is marked "not yet on your machines" until another machine of the cadre holds it.
- **Docs:** "Showing progress" in `docs/cadre/cadre-client.md`, and saving in `docs/cadre/notifier.md`.

## Known limits

- The marker never shows in the NativeScript app, nor on the browser's open chat strand, because neither calls `foundStrand` (`bug-reference-app-ns-created-strand-is-never-published`).
- The cadre-wide mark and the unfinished list can turn for a moment when the node writes its own address record or the notifier its presence mark. This is documented.
- PR #93 is still open. This work replaces it, so a person should close it rather than merge it.

## Review findings

**Fixed in this pass**

- **One failed read of the notifier's saved state lasted the whole session.** The new subscription to the write record reads that state as the client is built, instead of at first use. If the read failed then, for example because the phone was still locked, notices showed as off until the app restarted. A failed read is now tried again at the next use (`notifier-model.ts`). A new test in `test/notifier.spec.ts` failed before the fix and passes after it.
- **A store's `get()` is out of date while nothing is subscribed to it.** That is how every store in the package works, but it matters for a check made just before closing, and nothing said so. It is now stated at `Readable.get` and in "Showing progress", which gives the direct read to use instead.
- **The docs said a cadre of one machine never reads saved.** A record with nothing written reads held, so the sentence now says "once this device has written anything".

**Checked, with nothing to change**

- **The order of refused and held.** cadre-core's listener on the queue runs before the backend's, and the queue keeps an outcome before it announces it, so the acknowledgement always finds the failure counted. The model handles "refused" before the "held" that follows.
- **The table name `notifier.Seen`.** Optimystic names a queued write's tables as `schema.table` and does not change their case, so the presence mark is recognised. This was read in the source, not run against a real queue.
- **Node lifecycle.** A stopped node still answers with its records, a removal is recorded before `cadre:removed` fires, and an edge host reports every status change, so start, restart, removal and a change of party each reload or clear the records.
- **Change detection by identity.** cadre-core replaces a record when it changes and never edits one, so comparing objects is sound.
- **Reference apps.** React's and Svelte's store bindings and the NativeScript view model all stay subscribed while they show the marker.
- **Tests from the implement stage.** All kept: each covers branching logic, and none repeats another.

**Seen and left as they are**

- If a person changes the registration twice while offline and only the first change is refused, `saveFailed` shows until the registration is made again, even if the second arrives. Both write the same row, so one being refused without the other is unlikely, and repeating the change clears it.
- Turning notices off when none were on leaves a change marked as on its way, so the next presence mark can show `saving` until it is held. Cosmetic.

**No tickets filed and no tripwires recorded:** nothing major was found, and neither item above depends on a later change.

**Validation:** typecheck and full test suites for cadre-client, cadre-rn and the three reference apps, plus `check:svelte`; cadre-core's typecheck and its progress and block-holdings specs; lint over the changed packages; the docs, dependency-range, stale-build and typecheck-coverage checks. All pass. Not run: the rest of cadre-core's suite, because its only change moved a filter into a function those specs cover; `integration-tests`; the app bundles, which the implement stage built; and anything on a device or in a live browser.
