# App code on always-on machines

A party's always-on machines can do an app's [tasks](tasks.md) without their operators installing anything of the app. The app supplies its task handlers from the person's device, an owner approves them, and each machine runs them in a sandbox that reaches only what the app's manifest names. The operator installs Sereus's own package once, `@serfab/cadre-task-sandbox/node`, and grants it the app's strands and extension ([granting it on a machine](#granting-it-on-a-machine)).

The app-facing API (`publishAppCode`, the manifest's fields) is in `@serfab/cadre-task/app-code`; the handler's input and host functions are in the [sandbox package's README](../../packages/cadre-task-sandbox/README.md#running-apps-code-on-a-machine).

## What it promises

- **A machine runs only code an owner of the party approved,** over exactly the texts it stores. Code from anyone else, or altered after approval, is not run.
- **The code reaches only what the manifest grants:** the tables it exposes, with the actions named, on the app's strands and the app's own extension, and the signers it names. Nothing else of the machine, the party or the network.
- **A task runs under the code version it began under,** so work of several steps finishes under the code that started it.
- **The machine's own resources are bounded** by limits its operator sets.

## What runs in the sandbox

- **Only task handlers.** Finding tasks, ranking machines, waiting turns and handing on stay in the runner. A handler receives the task and the host functions, and reaches nothing else ([where a handler runs](tasks.md#where-a-handler-runs)).
- **The engine is SES (Hardened JavaScript) in a worker thread.** The worker's built-ins are frozen, and each call runs in a fresh compartment that reaches only what the host passes in. The worker has its own heap with a memory limit, and the host stops it when a call runs past its time. Node's `vm` module is not a security boundary, by Node's own statement.

  QuickJS compiled to WebAssembly would be a stronger boundary, but it interprets: on TallyNet's heaviest read it was about ten times slower than V8, which put a four-participant lift's step at several seconds. Revisit if a party must run code its owner did not sign.
- **What the compartment offers.** No timers, no network, no module loading, and a tamed `Date`, so the host gives a clock. Text and base64 encoding and random bytes are given; hashing, signature checks and signing are host functions.
- **One fresh compartment per handler call.** Nothing the handler held in memory survives the call. A step that must happen later is a task with a later not-before time, which the handler records, so a restart or a machine stopping loses nothing. Workers are kept between calls, because starting and locking down a worker costs several times what a compartment does.
- **The sandbox is Node-only, in its own package,** because cadre-task also runs on phones and in browsers, which run their own app's handlers without one. cadre-core does not know a sandbox exists.

## Where the code and its tasks live

- **In cadre-task's own extension, `cadretask`, shared by every sandboxed app** (`APP_CODE_EXTENSION`). It holds the `AppCode` rows and the task tables of every sandboxed app. The app installs it from the device beside its own extension. An app that installs a package on its machines instead keeps its task tables in its own extension.
- **An `AppCode` row is one version of one app's code:** the manifest, the bundle, the app's strand schema (`SAppConfig`) and its extension definition. A version is published once; a newer version is a new row. Rows are never removed.
- **An owner approves each row** with `ExtensionHandle.signOwner` over the app, the version and a hash of each stored text. A machine checks the approval against the party's live owner keys before it runs anything. The approval names the app, so code approved for one app cannot run as another's.
- **Each version's task types are distinct:** a manifest type `post` of version 3 of `app.ledger` runs as `app.ledger@3:post`. A machine runs every version it holds, so a task started under version 3 finishes under it while new work starts under the newest. A machine that has not received a version advertises none of its types, so it is not ranked for them.
- **Task keys carry the app** (`app.ledger/<key>`), because every sandboxed app's tasks share one set of tables. A handler sees the app's key alone.
- **A device can leave work for the code** with `recordAppTask`, which records a task of a named version's type; whichever always-on machine's turn comes does it.

## The manifest

The manifest says what the code may reach, and the host grants nothing else. `manifestProblems` checks one; a machine refuses a row whose manifest has a problem.

- **The app id,** whose strands the code reaches.
- **Its task types,** each with the bundle's handler name and the runner's settings ([what a task is](tasks.md#what-a-task-is)).
- **Triggers,** which turn data into tasks. A trigger names strand tables to watch and a select to run when one of them changes. Each row the select returns is a derived task: its key, deadline, and optionally payload, affinity, not-before time and eligible machines. The select is checked like any statement the code sends, so it reads only exposed tables, and it can join, such as to find the machines that hold an app's agent key.

  Derivation stays out of the sandbox because a trigger runs on every arrival on every machine.
- **The strand and extension exposures:** the tables the code may reach, each with its actions (read, insert, update, delete), and any functions beyond the computation functions every exposure allows.
- **The signers it uses** ([signing](#signing)).
- **Limits it asks for,** each capped by the machine's.

## What the code can reach

- **The app's strands and its own extension, through host functions.** The code sends one statement, or a batch of writes as one transaction, naming the strand by id among the app's strands this machine runs. The host runs it as this machine, so the strand's own schema checks apply. Each statement is prepared and checked against the exposure before it runs ([the check's gaps](../../packages/cadre-task-sandbox/README.md#limits)).
- **Hashing, signature checks and signing,** as host functions, so they run at the host's speed.
- **No network and no coordination.** The code communicates by committing rows; hand-off and the messages between machines are the runner's.
- **Narrow by default.** A table's actions are what the handlers need. The party trusts the app's code to write only what it means to; the narrowing limits the damage of a mistake.

## Signing

The host signs; a private key never enters the sandbox. The manifest names the signers the code uses, and the host refuses the others.

- **Keys the code asks to have made** (`made`). The code asks for a new key, gets a handle, and later signs by that handle. The key is made on this machine and kept in the app's part of the package's node-local slot, so it survives a restart, and a later step that signs with it is a task [pinned](tasks.md#naming-the-eligible-machines) to this machine. A made key signs exactly the bytes passed: it belongs to one app and signs nothing else, so other parties check its signatures without knowing Sereus. It lives until the code deletes it, and is lost with the machine.
- **The machine's identity key is not offered.** It signs the machine's address record and control-database approvals, and its peer id is the machine's address, so a signature the code made over arbitrary bytes would be indistinguishable from the machine's own. An app that needs a key standing for the machine makes one and publishes its public half in its own rows.

Signing as the party in a strand, and an owner's approval asked from a cadron, are [not built](../design/cadre-task.md#app-code-what-is-not-built).

## Granting it on a machine

The operator loads `@serfab/cadre-task-sandbox/node` and grants it the apps it may serve ([strand access](extensions.md#strand-access), [extension access](extensions.md#extension-access)). For every approved code row of a granted app, the package:

- **claims the app's storage replicas** with the code's strand schema, so the app's tables exist on this machine;
- **opens the app's extension** at the newest version's definition, which serves every version's code;
- **runs the triggers** of the newest version on each claimed strand when a watched table changes, and when another machine's data lands there.

The operator's options cap each app's limits; the package README lists them.

## Limits and accepted tradeoffs

- **The SQL check is built from Quereus's reports on a prepared statement,** not asked as each name resolves, so a route to data those reports miss would pass. The gaps are in the [package README](../../packages/cadre-task-sandbox/README.md#limits). Revisit when Quereus offers a statement authorizer or a list of what a plan resolved.
- **Only storage replicas are claimed.** A strand this machine already claimed with an older schema keeps it until the strand moves to a newer one, when it returns to a replica and is claimed again ([strand access](extensions.md#strand-access)). Revisit if code must change a strand's schema before the app does.
- **A newer extension version waits for this machine's queued writes** to the older one ([extension access](extensions.md#extension-access)); until then the older catalog serves the code.
- **A strand write needs the strand awake and a super-majority behind it.** The host wakes a hibernating strand; a write short of a super-majority fails the call, and the runner hands the task on or tries it again. Handlers are written to be harmless twice.
- **A trigger sees a change only when this machine hears it:** its own watch, or another machine's data landing here. A missed change waits for the next one. Revisit with a periodic run that does not wake hibernating strands.
- **The bundle is a row,** replicated to every machine of the party, phones included. That suits a bundle of a few hundred kilobytes changed rarely; a larger one needs blobs on the control network.
- **Every task row is a control-network commit** ([cadre tasks](tasks.md#limits-and-accepted-tradeoffs)). A party with many tasks an hour may write more than that suits; the likely remedy is a short task that records only its `TaskDone` row.
