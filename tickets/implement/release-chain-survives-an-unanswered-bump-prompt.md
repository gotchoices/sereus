description: When a release is run without a terminal, the version-bump step asks a question nobody can answer, gives up silently and reports success, so the release carries on with nothing bumped. The final safety check does stop it, but the cleanup commands it prints would delete the previous release's tag and throw away an unrelated commit.
architecture: docs/contributing/releasing.md
files: package.json, scripts/release-guard.mjs, scripts/release-guard.test.mjs, docs/contributing/releasing.md, tickets/backlog/bug-release-preflight-suggests-a-flag-yarn-release-cannot-pass.md
repro: verified
----

# What happens, and why

The 2.3.0 release was driven as separate commands with no terminal attached to standard input: `release-preflight.mjs --yes && yarn bump --no-push --release 2.3.0 && release-guard.mjs && …` (`tickets/.logs/release-2.3.0.attempt1.log`). `bumpp` printed its plan, printed `Bump? (Y/n)`, and then the process ended with exit status 0 — no manifest written, no commit, no tag. Because the status was 0, the `&&` chain went on to the guard, which read 2.2.0 out of the untouched manifests, found tag `v2.2.0` at an older commit than HEAD, and refused. The refusal was right; the advice printed under it was not:

```
git tag -d v2.2.0
git reset --keep HEAD~1
```

`v2.2.0` is a published tag, and `HEAD~1` would have dropped `8f75ed53`, the 2.3.0 release-notes commit, which the bump had nothing to do with. Nothing had been published, so nothing was lost, but an operator who followed the printed advice would have damaged the repository.

## Root cause

Reproduced on 2026-12-10 against the pinned bumpp 10.4.0 (`node_modules/bumpp/package.json`), in a scratch two-manifest git repository outside this tree, running `node node_modules/bumpp/bin/bumpp.mjs --recursive --no-push --release 1.1.0 < /dev/null`: exit 0, manifests unchanged, no commit, no tag.

bumpp asks its questions through the `prompts` package. `prompts` builds a readline interface and resolves its promise from a keypress event; it never listens for the end of input. With nothing on standard input there is no keypress and no end-of-input handler, so the promise never settles, Node's event loop drains, and the process exits 0 — a success status for a step that did nothing. bumpp's own code would have exited 1 had the prompt been *answered* with "no" (`versionBump` in `node_modules/bumpp/dist/shared/bumpp.0D8oR-Fd.mjs` calls `process.exit(1)` on a declined confirmation); the silent-exit path never reaches it. bumpp is a dependency, so this is not ours to fix in place.

Two prompts are affected, and `--yes` removes only one of them:

- **`Bump?`**, the confirmation, which `--yes` (`confirm: false`) removes entirely. Verified: `--recursive --no-push --yes --release 1.1.0 < /dev/null` bumps, commits and tags normally, exit 0.
- **the version choice** (`Current version 1.0.0 » major / minor / patch / …`), which appears whenever no `--release` is given, and which `--yes` does not touch. Verified: `--recursive --no-push --yes < /dev/null` printed the menu and exited 0 having changed nothing.

So `yarn release` cannot be made to work without a terminal by any flag: with no `--release`, the version choice has to be answered by a person. `CI=1` skips the preflight's own prompt and does not change this. The guard, which runs immediately after the bump and before anything is pushed or published, is the thing that catches it — and that is the right place for the check to live, by the guard's own stated premise that every refusal belongs to it rather than being spread across the chain. **Do not add a wrapper script around the bump to re-check what the guard already checks.** What has to change is the guard's diagnosis and its advice.

# Decisions this ticket carries

**The chain passes `--yes` to the bump.** `scripts/release-preflight.mjs` already requires the word `checked` to be typed before the chain starts; bumpp's `Bump?` is a second confirmation of a version the operator selected one keystroke earlier, and it is the prompt that caused this incident. The cost is measured and accepted: bumpp prints its plan — the thirteen manifest paths, the commit subject, the tag, and from-to — only inside the branch guarded by `confirm`, so `--yes` loses that display. In exchange bumpp still logs each updated file, `Git commit` and `Git tag`, and the guard immediately prints `v<version> tagged at HEAD, dist-tag …` and refuses if any publishable package's version differs from the root's, which is the thing the manifest list existed to let the operator eyeball.

**The guard only offers the undo commands when they are safe.** `git tag -d v<version>` and `git reset --keep HEAD~1` undo *the commit the bump just made*. They are right under exactly two conditions together, both decidable from the repository with no network call:

- HEAD's subject is `chore: release v<version>` for the version in the manifests. bumpp's default commit message is the literal `chore: release v` with the version appended (`bumpConfigDefaults`; there is no `bump.config.*` in this repository, so the default stands, and `29aca491 chore: release v2.3.0` in this history is it).
- HEAD is not already on the upstream branch. `git merge-base --is-ancestor HEAD @{upstream}` exiting 0 means the commit has left the machine, so resetting it would diverge from origin and may be undoing a published release. A missing upstream counts as "not pushed".

Outside those two conditions the guard prints no undo commands at all. That also covers the refusal for a version that is already fully published on npm, where HEAD *is* a release commit for the manifests' version but it is the previous release's, long since pushed: that refusal already points at `docs/contributing/releasing.md` → "Recovering", which is what the operator wants there, and it must never print undo commands.

**A residual case stays documented rather than coded around.** If someone deletes the local tag of a release that is unpushed and hand-made, the two conditions above both hold and the undo advice is still offered. The printed block should therefore say what it assumes — that HEAD is the commit the bump just made — rather than reading as an unconditional instruction.

# The guard's new shape

`scripts/release-guard.mjs` keeps its present structure: pure exported decisions over a plain `state` object, with `gitState` the only place that shells out, so `scripts/release-guard.test.mjs` can import the decisions without running git. Two facts join `state`:

```
state = {
  version, tagName, packages: [{ name, version }], tag,
  tagExists, tagCommit, headCommit,
  headSubject,   // git log -1 --format=%s
  headPushed,    // git merge-base --is-ancestor HEAD @{upstream} exited 0
}
```

Three new or changed decisions, each exported:

- `releaseCommitSubject(version)` — the subject bumpp writes, `chore: release v<version>`. One home for the string that both decisions below compare against.
- `bumpDidNotRunFailure(state)` — returns the single refusal for "nothing was bumped", or `undefined`. It fires when the tag is missing or not at HEAD **and** HEAD's subject is not the release subject for the manifests' version. Requiring both keeps a legitimately hand-made release commit whose tag sits at HEAD from being refused. When it fires, `localGuardFailures` returns it alone: every other finding in that state describes the *previous* release — the version, the tag and HEAD all still say what shipped last time — so reporting them alongside only misdirects the reader.
- `undoAdvice(state)` — `undoCommands(version)` when HEAD is the release commit and is not pushed, otherwise an empty list. `undoCommands` itself is unchanged. `reportRefusal` takes the list rather than calling `undoCommands` itself, prints the undo paragraph only when it is non-empty, and the already-fully-published call site passes an empty list outright.

The "bump did not run" message has to say what happened, why, and what to do next, in the voice the rest of the script uses. Something close to:

```
!  the bump did not run: the manifests still say 2.2.0, and HEAD is not its release commit
   (HEAD is "release notes for 2.3.0: extensions, activity detector; garden report").
   `yarn bump` exits 0 when one of its prompts gets no answer, which is what happens with no
   terminal on standard input, so the chain reached here with nothing bumped. Re-run the bump
   from a terminal, or name the version: `yarn bump --no-push --yes --release <version>`.
```

Truncate the quoted subject if it is long; the subjects in this repository's history run past eighty characters.

When no undo commands are printed, the closing paragraph still needs to say where things stand: nothing was pushed, nothing was published, and the bump changed nothing on this machine, so there is nothing to undo.

# Documentation

`docs/contributing/releasing.md` owns the release procedure and is the anchor. It is around 2,600 words against the 6,000-word budget, so there is room.

- **"Bump"** is the one home for the terminal fact: bumpp's prompts are answered by a person, and a prompt that gets no answer ends the step with a success status and nothing bumped, which the guard then refuses with "the bump did not run". The chain passes `--yes`, so the only prompt left in an interactive release is the version choice; a release driven by a script has to name the version with `--release`, and `CI=1` does not change that.
- **The six-step table**'s second row names `yarn bump --no-push --yes`.
- **"Preflight confirmation"** says only that `CI=1` skips the preflight's prompt and does not make the whole chain runnable without a terminal, linking to "Bump" rather than restating it.
- **"Recovering" → "The guard refused"** currently prints the two undo commands as if they always apply. It gains the condition: the guard prints them only when HEAD is the commit the bump made and that commit has not been pushed; otherwise it reports that the bump did not run and prints nothing to undo.

`scripts/release-guard.mjs`'s header comment describes the undo advice as unconditional ("On refusal it prints the commands to undo the unpushed bump"); it needs the condition too, citing the doc heading in the repository's `docs/<path>.md → "Heading"` form.

# Tests

The bug's reproduction lives at the lowest layer that reproduces it: the guard's pure decisions, which is where the wrong advice was produced. The silent exit itself belongs to a pinned third-party dependency and is recorded above rather than pinned by a test here; nothing in this repository can make bumpp exit non-zero, and a test that drove the real `bumpp` binary over closed standard input would be a test of bumpp's prompt library.

The existing fixture `healthy()` needs the two new fields, with `headSubject` derived from the fixture's own version so the override that releases `1.0.0-beta.1` keeps a matching subject, and `headPushed: false`. Three cases to add:

- An unbumped tree whose previous version's tag sits behind HEAD is refused as a bump that did not run — one failure, naming the version and HEAD's subject — and `undoAdvice` on that state is empty.
- A real release commit whose tag is missing still gets the undo commands: the refusal is the existing "tag does not exist", and `undoAdvice` returns both commands.
- A release commit already on the upstream gets no undo commands.

The existing "a tag that is not at HEAD is refused, naming both commits" case keeps its message precisely because the fixture's HEAD *is* the release commit; that is the distinction the change introduces, and it is worth a sentence in the test's comment. Which list `reportRefusal` is handed at each call site is wiring and gets no test of its own.

# TODO

- Reproduce once more if you want it in your own hands: a scratch git repository with a `package.json`, `node <repo>/node_modules/bumpp/bin/bumpp.mjs --recursive --no-push --release 1.1.0 < /dev/null`, then check the exit status, the manifest, `git log` and `git tag -l`. Delete the scratch directory afterwards; keep it outside this tree.
- Add `--yes` to the bump step of the `release` script in the root `package.json`.
- Add `headSubject` and `headPushed` to `gitState` in `scripts/release-guard.mjs`. The `merge-base` call must not throw on a missing upstream; treat a non-zero status as "not pushed", the same way `gitState` already treats a missing tag as a fact rather than an exception.
- Add `releaseCommitSubject`, `bumpDidNotRunFailure` and `undoAdvice`; short-circuit `localGuardFailures` on the first of them; pass the advice list into `reportRefusal` and give the already-fully-published call site an empty one.
- Update the script's header comment and the four places in `docs/contributing/releasing.md` named above.
- Extend `scripts/release-guard.test.mjs`'s fixture and add the three cases. Run `yarn test:release-guard`.
- Run `yarn lint` — it includes `yarn check:docs`, which checks the doc's size and that every link and heading anchor still resolves.

`tickets/backlog/bug-release-preflight-suggests-a-flag-yarn-release-cannot-pass.md` already carries the cross-reference this ticket owed it, under "Related: `CI=1` gets past this step and stops at the next one". Nothing to do there; it is listed in `files:` so that whoever works it sees this ticket first.
