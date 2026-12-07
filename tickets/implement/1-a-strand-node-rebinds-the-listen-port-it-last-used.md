description: A machine that shares a workspace with someone picks a fresh network port for that workspace every time it restarts, so the people it shares with keep dialling the port it used before and never reach it. Make each workspace come back on the port it last used.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/strand-network-config.ts, packages/cadre-core/src/strand-instance-manager.ts (`buildStrandRuntime`, the `createLibp2pNode` call and `vouchPublicAddrs` beside it), packages/cadre-core/src/public-address.ts (the address-manager seam that reports bound addresses), packages/cadre-core/src/strand-network-state.ts (the store this one mirrors), packages/cadre-core/src/node-local-snapshot.ts, packages/cadre-core/src/cadre-node.ts (`initializeStrandNetworkStateStore`, `getStrandNetworkStateStore`, the `networkState:` launch-config field, `forgetRevokedJoin`'s `forget` site), packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/package.json (subpath exports), packages/cadre-cli/src/commands/start-node.ts, packages/cadre-cli/README.md, packages/cadre-core/src/edge-node/config.ts, packages/cadre-core/src/edge-node/edge-node.ts, packages/cadre-core/src/edge-node/node-local.ts, docs/network/strand-addressing.md, docs/cadre/node.md
difficulty: hard
----

**From [PR #78](https://github.com/gotchoices/sereus/pull/78) and plan ticket `a-restarted-strand-node-is-reachable-where-its-peers-look`.** This ticket is the mechanism; `a-write-after-the-always-on-machine-restarts-reaches-it` is the end-to-end proof and depends on it.

## The defect

A machine runs one libp2p node per strand beside its control node. Those strand nodes cannot inherit the control node's configured port, so `strandNodeAddrs` (`strand-network-config.ts`) rewrites every configured direct port to `0` and the operating system picks a free one. Nothing remembers which one it picked. A process restart, and a hibernation wake — `releaseRuntime` stops the strand's libp2p node and the next build makes a new one — therefore moves the strand node to a different port, measured as `…/tcp/65052/ws` before a restart and `…/tcp/65082/ws` after.

Every address another party holds for that strand node names the old port: the record FRET forwarded, the list the formation carried, the table the saved network state restores. The strand node's peer id does not change (it is derived from the identity key and the strand id), so those addresses still name the right peer at the wrong place. The other party's member redial (`strand-peer-redial.ts`) dials them and nothing else, on a wait that doubles from 21.5 s, and never learns the new port.

Within one party this is already covered: `refreshStrandPeerAddrs` asks each sibling's control node, on its fixed port, for that sibling's live strand addresses on every reconcile pass. Across a party boundary there is no equivalent — `/sereus/strand-addr/1.0.0` answers authorized members of the asker's own cadre only — so a joiner's only recovery today is repeating the formation by hand, which a single-use invitation does not allow.

## The decision: keep the port, do not add cross-party re-resolution

The plan weighed the two routes the plan ticket named and picked **stable per-strand listen ports**, persisted per strand in node-local state, falling back to a new port only when the remembered one cannot be bound.

Cross-party re-resolution is **not** taken here. Letting another party's member ask a control node for a strand's current addresses means deciding who may ask and what they prove, because the per-stream protocol guard admits cadre members only. That is a specification question, and it is already on the board as option 3 of `blocked/decide-strand-reachability-behind-a-home-router`, whose own recommended default is "a relay baseline plus stable per-strand ports everywhere". Stable ports need no new authorization story, work for direct and relayed addresses alike, and are the base that decision's port-block direction would build on. If that decision later lands an invitation-authorized strand-addr, it becomes a second route rather than a replacement.

What stable ports do **not** fix is how long the other side waits before its next redial round — up to five minutes after a long outage. That is the separate, already-parked `backlog/feat-strand-redial-notices-a-peer-coming-back`, and it stays parked: nothing here changes the backoff.

## What delivery of the lone commit needs: nothing

The plan ticket asked whether a commit that returned with no other holder also needs work. It does not, and this is a finding to carry rather than a task.

Outside offline mode a commit made while no other member is connected succeeds on this machine alone and is reported `heldElsewhere: false` with `followed: true` (`docs/strands/writes.md` → "A commit's durability"). What delivers it afterwards is `peer-join-backfill.ts`: on a newly connected peer's identify result naming the strand's block-transfer protocol, the node pushes every committed block in its own store that the peer does not hold, and reports each accepted block back to Optimystic, which is what makes `strand:commit-held` fire. That is the case the under-replication ledger cannot cover — nothing was owed, because no peer was there to owe it to — and it is already exercised by `joiner-first-commit-over-slow-relay`'s restart and made-alone arms. So the contract is neither silent nor broken here; the only thing missing was the connection. This was settled by reading those two paths, not by a run, and the dependent ticket's scenario is what confirms it end to end.

## The design

### A new node-local record: the strand node's listen ports

One more node-local, never-replicated, per-party record, built exactly like the strand network state (`strand-network-state.ts`): per strand id, the direct listen ports this node last bound, keyed by the listen entry that asked for them.

```ts
/** Per strand: the direct listen ports this node last bound, keyed by the zeroed listen entry. */
export interface StrandListenPorts {
  /** Entry-shape fence, as the network state's own `version` is. */
  readonly version: 1;
  /** Zeroed listen entry (`/ip4/0.0.0.0/tcp/0/ws`) -> the port that entry bound. */
  readonly ports: Readonly<Record<string, number>>;
}

export interface StrandListenPortStore {
  readonly partyId: string;
  /** Synchronous, from the in-memory half, as `StrandNetworkStateStore.load` is. */
  load(strandId: string): StrandListenPorts | undefined;
  /** Replace; reflected in `load` synchronously, the promise tracks durability only. */
  save(strandId: string, ports: StrandListenPorts): Promise<void>;
  /** Drop the strand's ports — unpublished, join forgotten, this party revoked. */
  forget(strandId: string): Promise<void>;
}
```

Three implementations mirroring the network-state store, with no new machinery: `MemoryStrandListenPortStore` (the default when nothing is injected, so a node without durable storage behaves exactly as it does today), `PersistentStrandListenPortStore` over a `DurableSlot` through `NodeLocalSnapshot` (`payloadKey: 'strands'`, `unusableEntry: 'drop-entry'` — one damaged entry must not cost every other strand its port), and `FileStrandListenPortStore` behind a new subpath so `node:fs` stays out of the cross-platform entry.

`acceptEntry` rejects anything that is not a plain object with `version === 1` and a `ports` record whose every value is an integer in 1–65535. There is no `forgetGeneration` dance: unlike the network state, nothing saves these from outside the build path, so a save cannot arrive after a forget.

The key is the **zeroed** entry, which is what `strandNodeAddrs` emits, so an operator who changes a configured port keeps the remembered one and an operator who changes the interface or transport gets a cold start for that entry.

### Where the remembered port is applied, and where the bound one is read

A new module `strand-listen-ports.ts` holds the two transforms, so `strand-network-config.ts` stays the pure derivation it is today and the new concept is unit-testable without a node:

- **`applyRememberedListenPorts(listenAddrs, remembered)`** — for each entry of the list `strandNodeAddrs` produced, substitute the remembered port when one is held for that exact entry string. Entries with no port, and every `/p2p-circuit` entry, pass through untouched. Returns the new list and which entries a remembered port was applied to, because the retry below needs to know whether any were.
- **`boundListenPorts(listenAddrs, boundAddrs)`** — the ports to remember, read back from the addresses the node actually bound. A bound address is matched to a listen entry by its **protocol-name stack** (`ip4/tcp/ws`), since one entry on `0.0.0.0` yields one concrete address per interface and they all carry the same port. When two direct entries share a stack — `/ip4/0.0.0.0/tcp/0` beside `/ip4/127.0.0.1/tcp/0`, which the dedupe in `strandNodeAddrs` does not collapse — neither can be told from the other, so nothing is remembered for that strand and one log line says so.

`boundAddrs` comes from libp2p's address manager, not from `getMultiaddrs()`, which is announce-filtered. `public-address.ts` already owns that reach past the `Libp2p` interface and already filters `getAddressesWithMetadata()` to `type === 'transport'`; export a small helper from there and call it, rather than repeating the feature-checked accessor.

### In the build path

In `buildStrandRuntime`, between `strandNodeAddrs(config.network)` and `createLibp2pNode`:

1. Load the strand's remembered ports from `config.listenPorts` and apply them to `listenAddrs`.
2. Build the node. If the build fails on a listen address **and** a remembered port was applied, build once more with the remembered ports dropped — libp2p's transport manager runs at its default fault tolerance (db-p2p sets none), so an unbindable configured address throws `UnsupportedListenAddressesError` out of `start()` with the per-address cause in its message. Detect on that error name, or on `EADDRINUSE` in the message, and nothing wider: a retry on any failure would double the cost of every genuinely broken build.
3. After the node is up, beside the existing `vouchPublicAddrs` call — which reads the same bound addresses to expand declared hosts — read the bound ports and save them when they differ from what is held. Only on a difference: a persisted save rewrites the party's whole snapshot.

Nothing else moves. `vouchPublicAddrs` already expands `network.publicHosts` against whatever port this node bound, so a VPS or declared-host machine now advertises the *same* address across restarts — that is the cross-party half of the fix, and it falls out for free.

### Wiring

`CadreNodeConfig.strandListenPorts?: { store?: StrandListenPortStore }`, resolved by an `initializeStrandListenPortStore` built like `initializeStrandNetworkStateStore` — fail closed on a store scoped to another party — exposed by a `getStrandListenPortStore()` for diagnostics, passed to the launch config as `listenPorts:` beside `networkState:`, and forgotten wherever the network state is forgotten so a re-published strand id inherits no port claim.

`cadre-cli start` opens the file store in the node's state directory beside its three existing ones, which is the whole production fix: cadre-host and provider nodes are `cadre-cli` processes with a directory of their own. The edge node opens the persistent store over its node-local slot with a key of its own, which costs three lines and keeps the node-local state table honest even though a phone and a browser bind no direct listener.

## Edge cases & interactions

- **The remembered port is taken at restart.** The build throws on the listen address and the retry binds a fresh one, which is then remembered. Verified by a unit test of the retry predicate against a synthesized `UnsupportedListenAddressesError`, and by inspection of the retry arm; the dependent ticket's scenario covers it in a live node.
- **Rebinding straight after a stop.** The dependent scenario restarts with no gap at all (`DOWN_MS` defaults to 0), so a listening socket the operating system has not released yet would send every restart down the retry path and quietly undo the fix. Confirm from the scenario's log that the strand node comes back on its old port; if it does not, re-attempt the remembered port a bounded number of times over a second or so before falling back, rather than giving up on the first failure.
- **A hibernation wake.** Wake rebuilds the runtime through the same `buildStrandRuntime`, so it takes the remembered port with no extra code. Verified by inspection: there is one build path.
- **Several strands on one machine.** One entry per strand id, so each rebinds its own port. A port the operating system handed another strand while this one was hibernating falls to the retry path, and the strand that lost it remembers its new one.
- **A joiner that is itself restarted.** A relay-only node configures `listenAddrs: []`, so `strandNodeAddrs` emits no direct entry, nothing is remembered, and its reachability is its relay circuit address, which already survives a restart. Verified by a unit test that an empty and a circuit-only list are passed through unchanged.
- **Two direct entries with the same protocol stack.** `boundListenPorts` cannot attribute a bound port to one of them, so it remembers nothing for that strand and logs once. Unit-tested; the alternative, guessing by order, would swap two interfaces' ports across a restart.
- **`network.listenAddrs` changed between runs.** The key is the zeroed entry, so a changed interface or transport simply finds no remembered port; a save replaces the strand's whole map, so stale keys do not accumulate.
- **A strand unpublished, a join forgotten, this party revoked.** `forget` runs beside the network state's, so the ports go with it. Verified by inspection at the one call site.
- **A persisted entry that is damaged, foreign or unreadable.** `NodeLocalSnapshot` already decides all of it: a missing, unparsable or other-party slot cold-starts empty, an unreadable slot throws from `open`, and one bad entry is dropped while its siblings stand. Enforced by `acceptEntry`, unit-tested for the port-range check only.
- **The strand-addr RPC and the formation disclosure.** Both answer with the node's live addresses, so neither changes shape; what changes is that a sibling's or a responder's answer stops moving between restarts.
- **Two processes over one state directory.** Out of scope, and already recorded on `NodeLocalSnapshot`: snapshot writes are serialised in-process only, and every backend gives a node its own directory.

## Tests

One new spec, `packages/cadre-core/test/strand-listen-ports.spec.ts`, over the two pure transforms and the retry predicate — branching logic pinning named rules, one `it` per behaviour: substitution into a zeroed entry; a circuit entry and an empty list untouched; a bound port read back by protocol stack across several interfaces; two entries sharing a stack remembering nothing; the retry predicate accepting `UnsupportedListenAddressesError` and refusing an unrelated build failure.

No spec for the store: it is `NodeLocalSnapshot` again behind a `DurableSlot`, and the envelope, load policy and write serialisation are already its own. No spec for the config plumbing or the subpath export — `yarn lint` and the build cover them.

## TODO

- Add `strand-listen-ports.ts`: `applyRememberedListenPorts` and `boundListenPorts`, plus the retry predicate, with the module doc carrying the keying rule and the same-stack refusal.
- Export a bound-transport-addresses helper from `public-address.ts` and call it from the new module, so the address-manager seam keeps one home.
- Add `strand-listen-port-store.ts`: the interface, `MemoryStrandListenPortStore`, `PersistentStrandListenPortStore`, the snapshot spec and its `acceptEntry` port check.
- Add `strand-listen-port-store-file.ts` and its `./strand-listen-port-store-file` subpath export in `packages/cadre-core/package.json`.
- Add `CadreNodeConfig.strandListenPorts` to `types.ts` and the new names to `index.ts`.
- `cadre-node.ts`: `initializeStrandListenPortStore` (fail closed on a foreign party), `getStrandListenPortStore()`, `listenPorts:` on the launch config, and `forget` beside the strand network state's.
- `strand-instance-manager.ts`: apply the remembered ports before `createLibp2pNode`, retry once without them on a listen failure, and save the bound ports beside `vouchPublicAddrs` when they changed. Add the field to `StartStrandConfig` with the doc comment the other node-local inputs carry.
- `cadre-cli/src/commands/start-node.ts`: open `FileStrandListenPortStore` in `nodeStateDir` and pass it; add `strand-ports.<partyId>.json` to the state-directory list in `packages/cadre-cli/README.md`.
- Edge node: a node-local key in `edge-node/node-local.ts`, the store in `edge-node/edge-node.ts`, the input in `edge-node/config.ts`.
- Write `packages/cadre-core/test/strand-listen-ports.spec.ts`.
- Docs — `docs/network/strand-addressing.md`: a section under "Saved network state and redial" saying a strand node rebinds the port it last bound, what is remembered and keyed by what, what the fallback does, and that a declared host therefore yields the same address across restarts. Record in that document's "Limits and accepted tradeoffs" that a port lost to another process moves the node once and that cross-party re-resolution is still absent, citing `decide-strand-reachability-behind-a-home-router`.
- Docs — `docs/cadre/node.md`: a fifth row in the node-local state table, the fifth `Persistent…` line in the `DurableSlot` example, "all four" → "all five", the unusable-entry bullet, and `strand-ports` in the "Where each record is kept" row for `cadre-cli` and the app platforms.
- Run `yarn lint`, the cadre-core suite and the build. The live proof is the dependent ticket's scenario, not this one's suite — say so in the handoff.
