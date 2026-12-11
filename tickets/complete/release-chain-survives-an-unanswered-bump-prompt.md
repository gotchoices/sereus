description: A release run without a terminal used to ask a question nobody could answer and then carry on as if it had worked. The chain now answers that question up front, and when the version-bump step still writes nothing the safety check says so plainly instead of printing cleanup commands that would have deleted the previous release's tag.
architecture: docs/contributing/releasing.md
files: package.json, scripts/release-guard.mjs, scripts/release-guard.test.mjs, scripts/release-preflight.mjs, docs/contributing/releasing.md
----

# What shipped

Two problems from the 2.3.0 release attempt, both closed.

**The chain passes `--yes` to the bump.** `package.json`'s `release` script step 2 is `yarn bump --no-push --yes`, which removes bumpp's `Bump?` confirmation. The preflight's typed `checked` already serves as the confirmation, and the version was chosen one keystroke earlier. The cost is bumpp's plan display, which it prints only in the branch that is about to ask.

**The guard no longer prints undo commands that are wrong.** `scripts/release-guard.mjs` used to end every refusal with `git tag -d v<version>` and `git reset --keep HEAD~1`. In the state the 2.3.0 attempt produced, those two commands would have deleted the published `v2.2.0` tag and dropped an unrelated release-notes commit. They are now offered only when HEAD is an unpushed release commit for the version in the manifests, and a new refusal — "the bump did not run" — names the real problem when the manifests were never touched.

The guard's decisions stay pure functions over a `state` object, so the tests exercise them without running git. `state` gained `headSubject` (`git log -1 --format=%s`) and `headPushed` (`git merge-base --is-ancestor HEAD @{upstream}` exiting 0). One predicate, `headIsBumpOutput(state)`, answers "is HEAD what a bump leaves behind" — its tag at HEAD, or its subject the one bumpp writes — and both `bumpDidNotRunFailure` and `undoAdvice` ask it. `reportRefusal` takes the advice list rather than computing it, and prints a closing paragraph saying there is nothing to undo when the list is empty.

`gitState`'s `git` helper now pipes stderr instead of inheriting it, so the lookups that are *expected* to fail — a missing tag, a branch with no upstream — no longer print git's `fatal:` into the middle of the guard's report.

`docs/contributing/releasing.md` owns the procedure and carries the new facts: the `--yes` in the six-step table and in the by-hand bump, what `--yes` buys and costs, that a prompt which gets no answer ends the step with a success status and nothing bumped, and the condition under which the guard prints undo commands.

# Review findings

Read the implement-stage diff (`ticket(implement): release-chain-survives-an-unanswered-bump-prompt`) before its handoff summary. The implementation matched its specification closely; the findings below are all minor and all fixed in this pass. No ticket was filed — nothing found crossed the filing bar, and no finding named a class-level invariant.

## Fixed in this pass

**The two decisions asked different questions.** `bumpDidNotRunFailure` treated "the manifests' tag is at HEAD" as proof the bump ran, but `undoAdvice` decided solely on HEAD's subject. So a release commit whose tag sits at HEAD but whose subject is not bumpp's default — the hand-made case `bumpDidNotRunFailure` deliberately accepts, and any release made after `commit.message` is configured — got "there is nothing to undo here" while its commit and tag were both sitting local and undoable. That is the same class as the bug this ticket fixed (printed advice that does not match the repository), in the safe direction rather than the destructive one. Both now call `headIsBumpOutput(state)`, which is also the DRY fix: the predicate was spelled out twice, in two different partial forms. The destructive case stays guarded, because `!headPushed` is still required and a tag at HEAD on an unpushed commit cannot be a tag origin has on that commit.

**The already-fully-published call site's comment stated a wrong reason.** It said the empty advice list was because HEAD "is the previous release's and long since pushed" — neither of which the guard knows there. The reason the list must be empty is that the packages are on npm, so undoing the commit and tag that name them is the wrong move; the refusal points at "Recovering" instead. The comment now says that.

**The six-step table did not list the new refusal.** `docs/contributing/releasing.md`'s "What it can refuse" column for step 3 is the one place the guard's refusals are enumerated, and it still named four. It now leads with "A bump that did not run". The doc is at 2,886 words against the 6,000-word budget; `yarn check:docs` passes.

**`releaseCommitSubject`'s doc comment described a shape that no longer exists.** It said it was the one home for the string "both the 'bump did not run' refusal and the undo advice compare HEAD against"; after the refactor neither does, `headIsBumpOutput` does. It now records the fact that actually matters: there is no `bump.config.*` in this repository, so bumpp's default stands.

**A stale stage reference in a sibling ticket.** `tickets/backlog/bug-release-preflight-suggests-a-flag-yarn-release-cannot-pass.md`'s "Related" section pointed at `implement/release-chain-survives-an-unanswered-bump-prompt` by stage folder, which this transition invalidates. It names the slugs now.

## Parked as a tripwire

**A bump that writes the manifests and then dies before committing** makes `bumpDidNotRunFailure` fire with "the manifests still say <new version>" — literally true, and the refusal is still the right one, but "still" reads as though nothing was written. The implementer judged this an acceptable edge case rather than a third branch and asked for a second opinion; agreed. A third branch for a crash window inside a pinned dependency is not worth the code, and the preflight refuses a dirty tree so the operator would see the written manifests in `git status` anyway. Recorded as an accepted-tradeoff `NOTE:` on `bumpDidNotRunFailure` with its revisit condition, so the next reviewer does not re-find it.

## Checked and clean

**`--yes` against the pinned bumpp 10.4.0, from its source.** `-y, --yes` maps to `confirm: false` (`node_modules/bumpp/dist/cli.mjs`), and `printSummary` — the plan display the ticket accepted losing — is called only inside `if (arg.confirm)` in `versionBump`. The exit-0 mechanism is worth recording because it is not what the code reads like: both the `Bump?` confirmation and the version prompt have a `process.exit(1)` for an unanswered prompt, but neither is reached. `prompts` resolves from a keypress and never listens for end-of-input, so on a closed standard input the promise never settles, the event loop drains, and Node exits 0. That is why the version prompt behaves exactly like the confirmation, which is what the doc's claim in "Bump" rests on. The fix stage verified both empirically; the source agrees.

**Every reference to the bump step is consistent.** A grep for `bump --no-push` across the tree finds the `release` script, four places in the releasing guide, the guard's header and refusal text, the test file's header, and the preflight's header — all carrying `--yes`. `yarn bump` run on its own is unchanged and still confirms, which is right.

**The truncation comment's claim is true.** `quotedSubject` truncates at 72 characters because "subjects in this repository run past 80"; 45 of the last 200 commit subjects exceed 80, the longest is 185. The 72 is a formatting choice for the report's width, not a measured magnitude, and the comment does not claim otherwise.

**`headPushed` collapsing "not an ancestor" and "no upstream" into `false`** is correct for the only decision that reads it — both mean the commit has not left this machine — and the code says so. The guard cannot distinguish a detached HEAD or a missing remote from a simply-unpushed commit and does not need to.

**The guard run against this repository.** Manifests at 2.3.0, tag `v2.3.0` behind HEAD, HEAD the implement commit: the "bump did not run" refusal, naming HEAD's subject, no undo commands, exit 1, and no `fatal:` leaking from the tag or upstream lookups. Unchanged by this pass's refactor, which is the point.

## Tests

The implementer's three new cases each pin one branch of the new decisions and all survive review. One case added, for the defect found above: *an unpushed release commit with a tag at HEAD gets the undo commands whatever its subject*. The existing *a release commit whose tag is missing still gets the undo commands* pins the other arm, so the two together cover `headIsBumpOutput`'s disjunction at the layer that produced the wrong advice.

Nothing cut. One deliberate weakness is worth naming rather than fixing: `healthy()` derives its `headSubject` from `releaseCommitSubject`, so no test pins that string's literal value. That is correct — it mirrors a third-party default, and a test asserting a constant against itself would prove nothing. The real confirmation is `29aca491 chore: release v2.3.0` in this repository's history.

**Commands run, all green:** `yarn test:release-guard` (15), `yarn test:release-preflight` (15), `yarn test:release-finish` (16), `yarn test:release-support` (13), `yarn test:publish-package` (20), and `yarn lint` (ESLint plus `check:docs`: 77 Markdown files OK). No pre-existing failures surfaced.

# Not covered

The `release` chain was not run end to end; it publishes to npm, so steps 4 through 6 cannot be exercised from a ticket. Steps 1 to 3 are covered by their unit tests and by the real guard run above.
