description: A release run without a terminal used to ask a question nobody could answer and then carry on as if it had worked. The chain now answers that question up front, and when the version-bump step still writes nothing the safety check says so plainly instead of printing cleanup commands that would have deleted the previous release's tag.
architecture: docs/contributing/releasing.md
files: package.json, scripts/release-guard.mjs, scripts/release-guard.test.mjs, scripts/release-preflight.mjs, docs/contributing/releasing.md
----

# What changed

Two independent problems, both from the 2.3.0 release attempt.

**The chain now passes `--yes` to the bump.** `package.json`'s `release` script step 2 is `yarn bump --no-push --yes`. That removes bumpp's `Bump?` confirmation, the prompt whose unanswered state ended the step with exit status 0 and nothing written. The preflight's typed `checked` already serves as the confirmation, and the version was chosen one keystroke earlier.

**The guard no longer prints undo commands that are wrong.** `scripts/release-guard.mjs` previously ended every refusal with `git tag -d v<version>` and `git reset --keep HEAD~1` unconditionally. In the state the 2.3.0 attempt produced, those two commands would have deleted the published `v2.2.0` tag and dropped an unrelated release-notes commit. They are now offered only when HEAD really is an unpushed release commit for the version in the manifests.

Four new or changed exports in `scripts/release-guard.mjs`, all pure functions over the `state` object, so the tests import them without running git:

- `releaseCommitSubject(version)` — `chore: release v<version>`, bumpp's default commit message with the version appended. One home for the string the two decisions below compare HEAD against.
- `bumpDidNotRunFailure(state)` — the single refusal for "nothing was bumped". Fires when the tag is missing or not at HEAD **and** HEAD's subject is not the release subject for the manifests' version.
- `undoAdvice(state)` — `undoCommands(version)` when HEAD is the release commit and `headPushed` is false; an empty list otherwise.
- `localGuardFailures(state)` returns the bump-did-not-run refusal alone when it fires, because every other finding in that state describes the release that already shipped.

`gitState` gained two facts: `headSubject` (`git log -1 --format=%s`) and `headPushed` (`git merge-base --is-ancestor HEAD @{upstream}` exiting 0). `reportRefusal` takes the advice list rather than calling `undoCommands` itself; the already-fully-published call site passes an empty list outright, and the empty-list closing paragraph says nothing was pushed or published by this run and there is nothing to undo.

**One change beyond the ticket's TODO list**, worth a look: the `git` helper inside `gitState` now passes `stdio: ['ignore', 'pipe', 'pipe']`. `execFileSync` inherits the child's stderr by default, so the two lookups that are *expected* to fail — a missing tag, and now a branch with no upstream — were printing git's `fatal:` line into the middle of the guard's report. Piping captures it into the thrown error instead. This touches the pre-existing `rev-list` call as well as the new `merge-base` one.

# Verification done

**The bug, reproduced from scratch.** A scratch git repository outside this tree, one `package.json` at `1.0.0`, against the pinned bumpp 10.4.0:

- `node node_modules/bumpp/bin/bumpp.mjs --recursive --no-push --release 1.1.0 < /dev/null` → printed its plan, printed `? Bump? » (Y/n)`, exited **0**. Manifest still `1.0.0`, `git tag -l` empty, `git log` showing only the initial commit. This is the whole bug.
- The same command with `--yes` → `Updated .../package.json to 1.1.0`, `Git commit`, `Git tag`, exit 0, tag `v1.1.0` present, commit subject exactly `chore: release v1.1.0`. So `--yes` does make the bump work with no terminal, and the plan display is indeed the only thing lost.
- `grep` in `node_modules/bumpp/dist/shared/bumpp.0D8oR-Fd.mjs` confirms `commit = { ..., message: "chore: release v" }` and `formatVersionString` appending the version when the template has no `%s`. There is no `bump.config.*` in this repository, so the default stands.

Scratch repositories deleted afterwards; nothing left in the tree.

**The new refusal, against this very repository.** `node scripts/release-guard.mjs` on the current working tree — manifests at 2.3.0, tag `v2.3.0` at `29aca491`, HEAD the ticket commit — prints:

```
!  the bump did not run: the manifests still say 2.3.0, and HEAD is not its release
   commit (HEAD is "ticket(fix): release-continues-past-an-unanswered-bump-prompt").
   `yarn bump` exits 0 when one of its prompts gets no answer, which is what happens with no
   terminal on standard input, so the chain reached here with nothing bumped. Re-run the bump
   from a terminal, or name the version: `yarn bump --no-push --yes --release <version>`.

Nothing has been pushed and nothing has been published by this run, so there is nothing
to undo here.
```

Exit 1, and no undo commands — which is the fix: the old guard would have printed `git tag -d v2.3.0` and `git reset --keep HEAD~1` here.

**The no-upstream path.** `git merge-base --is-ancestor HEAD @{upstream}` in a scratch repository with no upstream was confirmed to throw a plain caught error with no stderr leak and no crash, yielding `headPushed: false`.

**Commands run, all green:** `yarn test:release-guard` (14 tests), `yarn test:release-preflight` (15), `yarn test:release-finish` (16), `yarn test:release-support` (13), `yarn test:publish-package` (20), `yarn test:check-docs` (8), and `yarn lint` (ESLint plus `check:docs`: 77 Markdown files OK). No pre-existing failures surfaced.

# Tests

Three cases added to `scripts/release-guard.test.mjs`, each pinning one branch of the new decisions:

- *an unbumped tree is refused as a bump that did not run, with nothing to undo* — the reproduction of this bug at the layer that produced the wrong advice: previous version in the manifests, its tag behind HEAD, HEAD an unrelated subject. Asserts one failure naming the version and HEAD's subject, and that `undoAdvice` is empty.
- *a release commit whose tag is missing still gets the undo commands* — the other side of `bumpDidNotRunFailure`'s two-part condition: the refusal is still the existing "tag does not exist", and `undoAdvice` returns both commands.
- *a release commit already on the upstream gets no undo commands* — `headPushed` alone suppresses the advice.

The `healthy()` fixture now derives `tagName` and `headSubject` from the version under test (so the `1.0.0-beta.1` overrides keep a matching release subject) and sets `headPushed: false`. The three overrides that spelled `tagName` out are now redundant and were removed. The existing *a tag that is not at HEAD* case keeps its old message because the fixture's HEAD **is** a release commit, and a comment there says so — that is the distinction this change introduces.

Not tested, deliberately: bumpp's silent exit itself, which belongs to a pinned third-party prompt library and cannot be made non-zero from here; and which advice list each `reportRefusal` call site is handed, which is wiring.

# Known gaps and things to look at

- **The residual case the ticket accepted rather than coded around.** Delete the local tag of a release that is unpushed and hand-made and the undo advice is still offered. The printed block now states its assumption ("assuming it is the one the bump just made") instead of reading as an instruction, which was the agreed mitigation. Worth confirming the wording carries that weight.
- **`bumpDidNotRunFailure` on a half-finished bump.** If bumpp writes the manifests and then dies before committing, the refusal says "the manifests still say <new version>, and HEAD is not its release commit" — literally true, and the refusal itself is correct, but the word "still" reads as though nothing was written. Judged an acceptable edge case rather than a third branch; say so if you disagree.
- **`headPushed` collapses two git answers into one.** "HEAD is not an ancestor of the upstream" and "there is no upstream" both become `false`. That is right for the decision being made, but the guard cannot distinguish a detached HEAD or a missing remote from a simply-unpushed commit, and does not try.
- **Subject truncation is 72 characters** with an ellipsis, chosen to fit the report's width and not measured against anything. The real subjects in this repository's history run past eighty.
- **`docs/contributing/releasing.md` is at 2,880 words** against the 6,000 budget after the additions. "Bump" grew from one paragraph to three; `check:docs` passes, so no paragraph crossed 120 words, but the second paragraph is close.
- **Two stale references fixed beyond the ticket's list**, both citing a chain this change altered: `scripts/release-preflight.mjs`'s header comment ("`yarn release` is six steps: … `yarn bump --no-push`") and the by-hand prerelease bump in the doc's "Prerelease" section. The latter now carries `--yes` so a by-hand prerelease matches what the chain does; if that is unwanted the ticket did not ask for it.
- **The `release` chain was not run end to end.** It publishes to npm, so there is no way to exercise steps 4 through 6 from a ticket. Steps 1 to 3 are covered by their unit tests and, for step 3, by the real run against this repository above.
