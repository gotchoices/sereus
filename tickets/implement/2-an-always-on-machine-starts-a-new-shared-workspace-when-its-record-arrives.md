description: A person's always-on machine is supposed to pick up every shared workspace their phone creates, but on a slow connection it can take five minutes to notice a new one. Until it does, nobody else can be let in through it. It should pick one up as soon as the record reaches it.
architecture: docs/strands/lifecycle.md#reactive-strand-management
files: packages/cadre-core/src/cadre-node.ts (`createStrandQueryable`, `strandWatcher` start and stop, `controlNode` storage repo), packages/cadre-core/src/strand-watcher.ts (`refresh`), packages/cadre-core/src/types.ts (`storageRepo`), docs/cadre/control-convergence.md, docs/strands/lifecycle.md, packages/integration-tests/src/scenarios/closed-join-through-inviters-always-on.integration.ts, .release-notes.pending.md
difficulty: medium
----

**From [gotchoices/sereus#75](https://github.com/gotchoices/sereus/issues/75), endpoint E9**, measured by [PR #74](https://github.com/gotchoices/sereus/pull/74)'s 150 ms arm.

# A machine that hosts every strand of its party can take five minutes to start a new one

## What was measured

PR #74 adds a scenario where a phone founds a closed strand, publishes a bound invitation naming its always-on machine, writes once, and stops; another party then joins through the always-on machine. Its 150 ms arm is marked `it.fails`, three runs of three: the always-on machine does not start the newly founded strand until `DEFAULT_STRAND_WATCH_BACKSTOP_MS`, five minutes. With the test's readiness budget raised, the strand is discovered at about 300 s and the join then completes in seconds. The loopback arm starts it at once.

Until that machine runs the strand it cannot answer a closed-strand join at all — issuing the joiner's membership invitation needs the strand live there — so a five-minute wait on the inviter's side is a five-minute wait before the invitation can be answered by anyone but the phone, which by then has gone.

## Why the backstop is the only path

`StrandWatcher` runs on a `CadreControl.Strand` and `CadreControl.JoinedStrand` table watch, with the five-minute backstop behind it. A table watch hears a commit made on this `Database` and whatever the Optimystic plugin reports about this node's storage moving a table's collection forward. `docs/cadre/control-convergence.md` → "What it hears and does not hear" lists two things it misses, and the measured behaviour is consistent with either of two readings:

- the `Strand` row's blocks reached the always-on machine's store and no table event followed — the plugin arms a table's storage reporting on that table's first full initialization, and on this machine the `Strand` collection did not exist when the watcher's first read touched it; or
- the blocks did not reach the store at all until something re-read them, which is control replication's own territory (`backlog/control-rereplication-broadcast-confirmation`).

Nothing available from reading the code settles which, and the difference does not change what to build, because one trigger covers both: the blocks have to land in this node's control store before the row can be read at all, and the store has a change feed that fires for every block that lands in it, push or commit.

## What to build

Wire the control node's storage-wide change feed (`OptimysticNodeAttachments.storageRepo.onAnyCollectionChange`, already surfaced on `Libp2pNodeWithRepo` and already consumed by the control catch-up) as a second trigger for `StrandWatcher`, beside the table watch and the backstop. `StrandWatcher.refresh()` is the existing public "re-read soon" entry point and goes through the same single-flight and coalescing rule every other run does.

This is not a workaround for the table watch. It is the same seam the first-sync gate deliberately uses for the same reason — a collection that arrives from another machine is below the table watch, and the gate's comment says so — and it belongs in the same place in the documentation.

**The feed is unfiltered**, so it fires for every block of every control collection. Collapse a burst before triggering: a store catch-up pushes many blocks and each raises an event, and each trigger costs one `queryStrands()`. The control catch-up on the same feed debounces at 250 ms and says why; match that order of magnitude and state the number chosen. Leave a `NOTE:` saying that the change event carries a collection id and that filtering to the two watched collections is the next step if the read ever shows up as cost — it is not available today, because the collection id is derived inside the Optimystic plugin and nothing in cadre-core can compute it.

Unsubscribe where the watcher is stopped, so a node that stops and starts again does not accumulate listeners.

Keep the five-minute backstop unchanged: it remains the path for a machine whose store never receives the blocks, which is the one case this trigger cannot cover.

## How this is verified

PR #74's scenario is the reproduction, and its 150 ms arm is the assertion: `it.fails` becomes a passing arm. If the maintainer does not merge that PR, this ticket writes the arm — `debt-join-through-a-sibling-machine-unscenarioed` owns that scenario's shape and now names the PR.

If the arm still fails after the change, the second reading above is the live one: the `Strand` row's blocks are not reaching the always-on machine's store within the test's budget, which is control replication's problem and not this one. Report that in the handoff with what the run showed, and do not widen this ticket to chase it — file it against the re-replication ticket named above. Run the arm at least three times before concluding either way; the PR's own result is three of three.

No unit test. The change is one subscription and one debounce on a seam with an existing precedent, and a test of it would assert that a listener was registered — wiring, which the bar excludes.

## Edge cases & interactions

- **A node with no control storage.** A client builds no storage repo, so the attachment is absent; the watcher then runs on the table watch and the backstop exactly as today, with one log line saying so. The first-sync gate takes the same posture for the same reason. Verified by inspection.
- **A burst during a store catch-up.** The debounce plus the watcher's existing single-flight rule has to collapse it to a small number of reads, not one read per block. This is the one cost the change introduces and the thing to check in the measured run. Verified by the scenario run's log line count.
- **A strand the filter rejects.** A trigger re-reads and re-evaluates; a rejected strand stays rejected, and a provisionally admitted one is re-checked as on any other run. No new path. Verified by inspection.
- **A strand whose launch is in its retry backoff.** A run during the backoff must not bypass it — the watcher's own `nextAttemptAt` gate owns that, and a more frequent trigger must not become a faster retry ladder. Verified by inspection of the launch-retry gate, which is the one place a higher run rate could change behaviour.
- **The listener outliving the watcher.** A `stop()` that leaves the subscription registered leaks a closure over a disposed watch; `refresh()` is already a no-op once stopped, so the failure is a leak rather than a fault, which makes it easy to miss. Verified by inspection of the start and stop pairing.
- **A node that hosts no strands at all** (`strandFilter` of `none`). It still runs the watcher; the extra reads are the same shape. Verified by inspection.

## TODO

- Subscribe the control node's storage change feed after the strand watcher starts, debounced, triggering `StrandWatcher.refresh()`; unsubscribe where the watcher stops.
- Log once when the node exposes no storage repo, as the first-sync gate does.
- Add the `NOTE:` about filtering by collection id being the next step if the reads show up as cost.
- Add the third bullet to `docs/cadre/control-convergence.md` → "What it hears and does not hear" (a collection that did not exist when the table was first read) and the matching trigger to its consumer table; name the new trigger in `docs/strands/lifecycle.md` → "Reactive strand management".
- Run PR #74's 150 ms arm three times and report the time from founding to the always-on machine starting the strand, before and after.
- Record the behaviour change in `.release-notes.pending.md`.
- Run the build and `yarn lint`.
