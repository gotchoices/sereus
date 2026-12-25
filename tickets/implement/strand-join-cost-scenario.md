description: Build a repeatable measurement of what it costs a new person to join a shared space that already has many members, so we can tell whether our release has the slow, heavy joins another team reported.
architecture: docs/cadre/node.md#a-node-that-holds-no-strand-blocks
files: packages/integration-tests/src/scenarios/strand-join-cost-by-size.integration.ts (new), packages/integration-tests/src/harness/ws-byte-counter.ts (new), packages/integration-tests/src/harness/cpu-load.ts (new), packages/integration-tests/src/harness/index.ts, packages/integration-tests/src/harness/block-store-probe.ts, packages/integration-tests/src/harness/stream-counter.ts, packages/integration-tests/src/harness/strand-machine.ts (`awaitPartyKey`), packages/integration-tests/src/scenarios/strand-reattach-first-sync-measure.integration.ts (pattern), docs/contributing/gates.md ("Opt-in measurements"), docs/contributing/topology-coverage.md ("Opt-in measurements")
----

# An opt-in scenario that measures a strand join by strand size

This ticket builds the instrument and proves it at the smallest size. `debt-cost-of-joining-a-large-strand-unmeasured`, which depends on it, runs the full set, writes the conclusion into the docs and files tickets for what it finds.

## Background

VoteTorrent reported (https://risav.dev/vt, "A join at 1,000 voters") that a join grew from 4.8 s and 7 MB at 10 members to 181 s and 225 MB at 1,000, on a modified cadre-core. We want the same curve for our code, for a joiner that stores the strand's blocks and for one that does not (`roles: { strandCohortMember: false }`).

## Design

One **arm** is one combination of member count, joiner kind and storage kind. Each arm has its own founder, its own fill, its own joiner and its own report, so no arm inherits state from another.

**Topology.** Founder A: one `CadreNode`, `nodeClass: 'server'`, `enableRelay: false`, the harness's default loopback WebSocket listener. It founds a CLOSED strand with `foundStrand` on `loadChatSimpleSchema()`. Joiner B: another party, `nodeClass: 'device'`, `listenAddrs: []`, `enableRelay: false`. B listens nowhere, so every connection between them is one B dialed; the byte count depends on that. No relay: the report being checked was direct, and a relay in the same process would add its CPU time to the join.

**Fill, by ordinary writes on A's own database.** For each synthetic member, five commits: `issueInvite`, `consumeInvite`, `registerMemberPeer` (with `randomPeerId()`), one `App.Participant` row, and `JOIN_COST_MESSAGES` `App.Message` rows (default 1), one commit each. The manager key is `strandMemberKeyPair(await awaitPartyKey(A, strandId, 'A'))`. Leave the membership and admission loops on their production settings.

**Join, through the real handshake.** `A.createOpenInvitation` + `publishFormationInvite` bound to the strand, then on B `formStrand` and `addStrand`. The clock starts at `formStrand`. Set `strandFirstSync.timeoutMs` well above any expected time.

**What an arm reports**, one line per checkpoint, all relative to the `formStrand` call:

| Checkpoint | Meaning |
|---|---|
| formed | `formStrand` returned |
| writable | `addStrand` resolved |
| first read | one `App.Participant` row read (`limit 1`) |
| full read | every `App.Message` row read, count checked against the fill |
| first write | one insert by B committed |
| later | `JOIN_COST_LATER_S` seconds after the first write (default 120) |

First read and full read are separate because a full scan is the app's own choice and grows with the data whatever the joiner's kind.

At each checkpoint: bytes received and sent by B's strand node, and streams per protocol since the previous checkpoint. At first write and at later: blocks in B's store (`readDurableBlockIds`, and `readBlockIndex` for the committed ones) and, for file storage, files and bytes under B's strand scope. Also report the founder's block count, highest revision, and files and bytes on disk just before the join and at later; the fill time; and the process CPU time spent between `formStrand` and first write, which is less sensitive to other programs than elapsed time.

**Bytes: `harness/ws-byte-counter.ts`.** `counting-proxy.ts` sits in front of a relay, and here there is none, and it adds up both directions. Instead subclass the global `WebSocket`, as `ws-latency.ts` does, and tally per remote port: add `byteLength` in a `message` listener and in an overridden `send`. `@libp2p/websockets` dials through the global constructor, so this sees each socket a node dials. The port of A's strand node (from `getMultiaddrs()`) selects the strand's traffic and leaves out the control network's. Return a handle with a per-port reading and a `restore()`. State in its header that it counts WebSocket payload (no frame or TCP headers) and only for the dialing side.

**CPU load: `harness/cpu-load.ts`.** Other repositories' ticket runners share the usual development machine and sometimes use all of it. A small helper samples total CPU from `os.cpus()` over about 1.5 s and returns a percentage. The scenario samples just before the join clock starts and just after first write, prints both, and marks the arm's times `BUSY, DISCARD` when either is above `JOIN_COST_MAX_LOAD` (default 35). Counts stay valid in such a run.

**Storage.** `captureRawStorage()` per node, with a factory of `memoryNodeStorage()` or `fileNodeStorage(join(home, who, scope))` in a `mkdtemp` directory that the arm removes in its `finally`.

**Switches.** `JOIN_COST_MEASURE=1` turns the file on. `JOIN_COST_MEMBERS` (default `10,100,300`), `JOIN_COST_JOINERS` (`storing,client`), `JOIN_COST_STORAGE` (`memory,file`), `JOIN_COST_MESSAGES`, `JOIN_COST_LATER_S`, `JOIN_COST_MAX_LOAD`. Parse them strictly and only when the file is on, as `strand-reattach-first-sync-measure` does. Each arm is one `it`, and ends with one `RESULT` line holding every figure.

## What a throwaway prototype showed (2026-12-24)

Sereus `3260ece0`, linked Optimystic checkout at `2d75fd2d` and Quereus at `8b096084f`. One run each. The machine was busy (32 to 83% CPU) for all of them, so **no time below may be quoted as a result**; they only show that the design is practical. "Later" was 30 s in the first row and 5 s in the others.

| Members | Joiner | Storage | Fill | Founder's blocks | Received at writable | Received at later | B's blocks |
|---|---|---|---|---|---|---|---|
| 10 | storing | memory | 1.5 s | 45 | 0.50 MB | 0.55 MB | 45 |
| 10 | client | memory | 1.8 s | 45 | 0.55 MB | 0.85 MB | 0 |
| 100 | storing | memory | 18.5 s | 86 | 1.55 MB | 1.66 MB | 86 |
| 100 | client | memory | 17.9 s | 86 | 1.08 MB | 1.47 MB | 0 |
| 40 | storing | file | 25.5 s | 53 | 1.32 MB | 2.47 MB | 53 |

- Both instruments work: a storing joiner ended with exactly the founder's block count, a client with none.
- Fill time per member was steady from 25 to 100 members in memory (about 180 ms). File storage took about 640 ms. At those rates 300 members is about 1 minute in memory and 3 to 4 minutes on files, if the rate holds.
- **Disk use is not settled at first write.** The founder's directory went from 10.6 MB to 2.2 MB within 5 s of it, and the joiner's from 2.1 MB to 1.0 MB. Read disk at both checkpoints and never quote the first alone.
- Under a saturated CPU, Vitest needed over 80 s just to load the modules. Do not wrap the run in a short timeout: killing it shows up as "Worker exited unexpectedly".

## Edge cases & interactions

- **The byte count misses a connection.** If A ever dialed B, that traffic would not be counted. By inspection B has no listener; also throw if B's strand node holds a connection to A whose `direction` is not `outbound`.
- **The selected port saw nothing.** Throw if the received count at writable is 0, rather than report a free join.
- **Vacuous client arm.** Throw if a client arm's store holds any block, or if its strand node does not report `servesBlocks === false`. Throw if a storing arm holds none at later.
- **Short fill.** The full read must return the filled count, or the arm fails.
- **A fill write is refused.** Let it throw with the member number. Do not retry silently, since a retry changes the revision counts being measured.
- **Restoring the global.** `restore()` goes in the `finally`, after both nodes stop. `ws-latency.ts` also replaces `WebSocket` when its environment variables are set; the counter wraps whatever is installed and puts back exactly that.
- **Teardown.** Stop both nodes with `Promise.allSettled`, then delete the temporary directory. A failed delete is logged, since Windows can hold a file briefly. The directory is under the system temp folder and holds no `link:` junctions.
- **Idle runner timeout.** Print fill progress every 25 members and a line at least once a minute in the later wait.
- **The switch is off.** The file is collected and skipped, and `yarn test` must not start a node for it.

No test is needed for the two helpers: the checks above fail an arm in which either one is wrong.

## TODO

- Add `harness/ws-byte-counter.ts` and `harness/cpu-load.ts`, and export them from `harness/index.ts`.
- Write `strand-join-cost-by-size.integration.ts`, with a header giving the question, the topology, the switches and the limits: one founder signs everything, so commit proofs are smaller than in a strand with four storing machines; everything shares one process and one event loop; the members are rows, not running machines.
- Run the four 10-member arms and check each figure for sense. Results go in the next ticket, not here.
- Add the row to the table in `docs/contributing/gates.md` ("Opt-in measurements") and to the one in `docs/contributing/topology-coverage.md`. `gates.md` measured 5,471 words (`wc -w`) against a limit of 6,000.
- Run `yarn lint` and the package's `typecheck`.
