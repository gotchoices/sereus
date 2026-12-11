description: When the release command runs without a terminal to answer it, the version-bump step's "Bump?" question gets no answer and the bump quietly does nothing, yet the release carries on. The final safety check then refuses, which is correct, but the undo commands it prints would delete the previous release's tag and throw away an unrelated commit.
files: package.json, scripts/release-guard.mjs, scripts/release-preflight.mjs, docs/contributing/releasing.md
repro: observed (2.3.0 release, tickets/.logs/release-2.3.0.attempt1.log)
severity: moderate
likelihood: occasional
----

# What happened

The 2.3.0 release was run non-interactively (`release-preflight.mjs --yes && yarn bump --no-push --release 2.3.0 && release-guard.mjs && …`), with no TTY on stdin.

- `bumpp --recursive` printed the plan and its `Bump? (Y/n)` prompt, read EOF, made no commit and no tag, and **exited 0**. So the `&&` chain went on to the guard.
- `release-guard.mjs` read the version from the unchanged manifests (2.2.0), found tag `v2.2.0` at an older commit than HEAD, and refused with "tag v2.2.0 points at fa4d34f6, but HEAD is 8f75ed53".
- Its undo advice was `git tag -d v2.2.0` + `git reset --keep HEAD~1`. That would delete the published 2.2.0 tag and drop `8f75ed53`, the 2.3.0 release-notes commit, which has nothing to do with the bump. Nothing had been published, so no harm was done, but following the printed advice would have caused real damage.

The retry with `yarn bump --no-push --yes --release 2.3.0` released correctly.

# Expected

1. A bump that did not happen stops the chain, or the chain never asks. `yarn release` already confirms in `release-preflight`. Passing `--yes` to bumpp in the `release` script would remove the second question. Decide whether preflight's confirmation is enough, and document the choice in `docs/contributing/releasing.md`.
2. The guard recognises "no bump happened": HEAD is not a release commit, or the manifests' version already has a tag that predates HEAD, or the version is already on npm. In that case it says the bump did not run and prints **no** undo commands. Undo commands are only right when HEAD is the bump commit and the tag is the one the bump just made.

# Notes

- `undoCommands(version)` in `release-guard.mjs` assumes HEAD~1 is the pre-bump state. Gate the advice on HEAD's commit subject being `chore: release v<version>` (bumpp's commit message), or on an equivalent check.
- Add guard unit cases: an unbumped tree where the previous version's tag is behind HEAD gets a "bump did not run" refusal with no undo commands.
