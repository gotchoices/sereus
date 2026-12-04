description: A machine is told when a shared record changes, but not reliably when it receives the very first record of a given kind — so whatever was waiting for that first one can sit idle for minutes. One part of the system just got a private workaround for this; the rest did not.
architecture: docs/cadre/control-convergence.md#what-it-hears-and-does-not-hear
files: packages/cadre-core/src/table-change-watch.ts (`watchTables`, `TableWatchRegistry`, the module header's "consumers keep a backstop"), packages/cadre-core/src/control-database.ts (`watchTables`, `watchMembershipTables`), packages/cadre-core/src/cadre-node.ts (`armStrandWatchStorageTrigger` — the landed one-consumer workaround, and the membership-gate and party-machine watches' own NOTEs), packages/cadre-core/src/pending-join-runner.ts (`PENDING_JOIN_BACKSTOP_MS` and its NOTE), docs/cadre/control-convergence.md (the consumer table under "Scheduling")
repro: static
tradeoffs: every consumer already carries a backstop, which is the documented answer and is correct for all but the first row; moving the extra wake into the shared seam makes every consumer pay re-reads it may not need, and the one consumer where the wait was actually user-visible has already been fixed.
----
# A control table watch cannot be relied on for the first row a table receives

Found in review of `an-always-on-machine-starts-a-new-shared-workspace-when-its-record-arrives`.

## The rule, and the hole in it

Cadre's consumers wait on `watchTables` rather than polling. The seam hears a commit made on the local `Database` and, through the Optimystic plugin, a change this node's storage took in from elsewhere. [What it hears and does not hear](../../docs/cadre/control-convergence.md#what-it-hears-and-does-not-hear) lists the gaps, and the seam's own header gives the standing answer to them: **every consumer keeps a backstop.**

That answer holds for every row but one. The plugin arms a table's storage reporting on that table's **first full initialization**, and a consumer's first read is normally what performs one — but a read the committed-read path served is provisional and arms nothing, and neither does a read that failed. So the row most likely to go unheard is the **first row the table ever receives on this machine**, and the consumer whose whole job begins with that row waits out its backstop.

`an-always-on-machine-starts-a-new-shared-workspace-when-its-record-arrives` is one instance, measured: an always-on machine never heard the `Strand` row its party's phone had just founded, and waited the strand watcher's five-minute backstop. Until it ran the strand it could not answer a members-only join through it, so the invitation naming it was answerable by nobody for those five minutes.

Note what is **not** the explanation, so nobody re-derives it: the collection is not missing party-wide. `ControlDatabase.commitEmptyControlCollections` commits an empty collection for every `CadreControl` table at genesis, so on a party founded on a current build the `Strand` collection exists before any machine joins. Which of the unarmed-reporting paths that machine met was never established — the scenario measures the symptom and the fix.

## Why this is a seam ticket and not a second point fix

The fix that landed wires the trigger by hand for one consumer: `CadreNode.armStrandWatchStorageTrigger` subscribes the control store's change feed and debounces a `StrandWatcher.refresh()` out of it. It works, it is measured, and it is private to that one consumer. Every other consumer in the table under [Scheduling](../../docs/cadre/control-convergence.md#scheduling) still has only its backstop for its own first row:

- **The pending-join runner** is the next instance with a person waiting at the end of it. Its tables include `JoinRequest`, and a request a sibling machine of the party wrote replicates in; on a machine that has never handled one, that first row may raise no event, and the machine then does not help with the join for up to `PENDING_JOIN_BACKSTOP_MS` (10 minutes). That module's NOTE weighs only the other gap — a machine outside the table's cohort on a party above 16 machines — so this case is unconsidered rather than declined. **Static: read from the code, not observed.** What would confirm it is a two-machine inviting party where the second machine has never seen a join, logging whether its runner's first pass comes from an event or from the backstop.
- **The membership gate watch** and **the party-machine watch** each already carry a NOTE arguing their own exposure is covered, because nothing acts on the rows in question until a row on an already-read table refers to them. Those arguments should be re-read against this framing rather than assumed — they were written about a table *not yet read*, which is a narrower claim than *read without arming*.
- **The party-key watch** and the **revoked-peer enforcer** name their backstops as the path for a change their storage never announces, with no view on first rows either way.

## What good would look like

The invariant worth having is that **a consumer of a control table watch does not have to know about the plugin's initialization rule.** Whatever shape that takes, it should mean:

- A consumer that must act on the first row a watched table receives is woken by something other than its backstop, without hand-wiring a second subscription per consumer.
- The extra wake is bounded and visible: the landed instance debounces the store feed over 250 ms and relies on the watch's existing single-flight and coalescing to collapse a catch-up burst, which measured 26 reads across three nodes over 12 s. Whatever replaces it should be measurable the same way, on a party with several strands and machines as well as on a three-node scenario.
- The cost is not paid by consumers that do not need it. A node whose `strandFilter` can never admit a strand, or a consumer with no first-row dependency, should not be re-reading on every block that lands.
- `docs/cadre/control-convergence.md` stops needing a bullet that says "this seam cannot be relied on for first rows, so one consumer went around it".

An alternative worth weighing before building anything: establish *why* a first row goes unheard and close it in the plugin's reporting instead, which would retire the class outright and let the landed workaround be deleted. That is in `../optimystic`, which is not ours to edit — so it would be a report, not a change here.
