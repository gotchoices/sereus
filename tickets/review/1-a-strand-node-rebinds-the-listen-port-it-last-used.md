description: A machine that shares a workspace picked a new network port for that workspace every restart, so the people it shares with kept dialling the old one. Each workspace now comes back on the port it last used; this is the review of that change.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/strand-listen-ports.ts (new), packages/cadre-core/src/strand-listen-port-store.ts (new), packages/cadre-core/src/strand-listen-port-store-file.ts (new), packages/cadre-core/test/strand-listen-ports.spec.ts (new), packages/cadre-core/src/public-address.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts, packages/cadre-core/src/index.ts, packages/cadre-core/package.json, packages/cadre-core/src/edge-node/{node-local,config,edge-node,dissolve,index}.ts, packages/cadre-cli/src/commands/start-node.ts, packages/cadre-cli/README.md, packages/cadre-rn/src/node-local.ts, docs/network/strand-addressing.md, docs/cadre/node.md
difficulty: hard
----

**Implemented from the plan in `implement/1-a-strand-node-rebinds-the-listen-port-it-last-used`, which came from [PR #78](https://github.com/gotchoices/sereus/pull/78).** The end-to-end proof is the dependent ticket `a-write-after-the-always-on-machine-restarts-reaches-it`, still in `implement/`; nothing in this change is proved by a live node inside the cadre-core suite, and that is deliberate — see "What is NOT proved here".

## What landed

A strand node now asks for the direct listen port it last bound, instead of taking a fresh operating-system-assigned one on every build.

**`strand-listen-ports.ts` (new)** — the three pure rules, so they are testable without a node and `strand-network-config.ts` stays the pure derivation it was:

- `applyRememberedListenPorts(listenAddrs, remembered)` substitutes a remembered port back into the zeroed entry that asked for it, and reports which entries took one (`applied`). A circuit entry, an entry naming no port, an unparsable entry and a persisted value outside 1–65535 all pass through untouched.
- `boundListenPorts(listenAddrs, bound)` reads the ports to remember off the addresses the node actually bound, matching a bound address to a listen entry by its **protocol-name stack** (`ip4/tcp/ws`) rather than its host, because one entry on `0.0.0.0` reports one address per interface and they share a port. Two entries sharing a stack ⇒ nothing is remembered for that strand, with one log line.
- `isListenAddrBindFailure(error)` accepts libp2p's `UnsupportedListenAddressesError`, or `EADDRINUSE` anywhere in the message, and nothing else.

**`strand-listen-port-store.ts` / `-store-file.ts` (new)** — the node-local record, built like `strand-network-state.ts`: `MemoryStrandListenPortStore` (the default, so a node that injects nothing behaves exactly as before), `PersistentStrandListenPortStore` over a `DurableSlot` through `NodeLocalSnapshot` (`payloadKey: 'strands'`, `unusableEntry: 'drop-entry'`), and `FileStrandListenPortStore` behind the new subpath `@serfab/cadre-core/strand-listen-port-store-file`. No `forgetGeneration`: nothing outside the build path saves these.

**`public-address.ts`** — a new exported `boundTransportAddrs(node, label)` and a private `transportAddrs(addressManager)`, so the reach past the `Libp2p` interface and the `type === 'transport'` filter keep one home; `vouchPublicAddrs` now calls the same helper.

**`strand-instance-manager.ts`** — in `buildStrandRuntime`: the remembered ports are applied before the node is built; the options object became a `buildNode(entries)` closure so `createStrandNode` can rebuild **once** on the zeroed entries when the first attempt applied a port and failed on a listen address; and `rememberBoundListenPorts` saves what was bound, beside the existing `vouchPublicAddrs` call and only when it differs from what is held. `StartStrandConfig.listenPorts` is the new input.

**Wiring** — `CadreNodeConfig.strandListenPorts.store`, `initializeStrandListenPortStore` (fail-closed on a foreign party), `getStrandListenPortStore()`, `listenPorts:` on the launch config, and `forget` inside `forgetStrandPeers` so a strand's ports go wherever its saved network state goes. `cadre-cli start` opens the file store in `nodeStateDir` (`strand-ports.<partyId>.json`). The edge node opens the persistent store over a new node-local key `strand-ports.<partyId>`, deletes it on dissolve, and re-exports the key through `@serfab/cadre-rn/node-local`.

## What was verified, and how

**Gates, all green:** `yarn lint` (ESLint + `check:docs`), `yarn build`, `yarn typecheck`, and the full `@serfab/cadre-core` suite — 207 files, 2812 passed, 1 skipped (the skip is pre-existing). Also `@serfab/cadre-rn` (146), `@serfab/cadre-cli` (298 + 1 pre-existing skip), `@serfab/reference-app-rn` (180) and `@serfab/reference-app-web` (11), because each touches the stores this change widened. No pre-existing failures surfaced, so `tickets/.pre-existing-error.md` was not written.

**One new spec, `packages/cadre-core/test/strand-listen-ports.spec.ts`** (11 cases). Each pins a named rule with real branching behind it:

| Case | What it pins |
|---|---|
| substitutes a remembered port into the entry that asked for it | the zeroed-entry key, and that the substitution reaches the port component |
| leaves an entry nothing is remembered for | a partial map applies per entry, and `applied` reports only what moved |
| circuit entry and empty list untouched | a relay-only device remembers nothing and is unaffected |
| a persisted value that is not a port | `0`, `70000` and `1.5` are refused rather than handed to libp2p |
| one entry's port read back off several interfaces | the protocol-stack match, which is the whole attribution rule |
| two stacks told apart | `/ip4/0.0.0.0/tcp/0` and `…/tcp/0/ws` get their own ports |
| two entries sharing a stack | remembers **nothing** rather than guessing by order |
| no direct entry; a relayed bound address | neither contributes a port |
| the predicate on libp2p's error name | the retry arm fires on a refused listen address |
| the predicate on an `EADDRINUSE` message | it still fires through a wrapper that folded the message in |
| the predicate on an unrelated failure | a genuinely broken build still fails once, not twice |

No spec for the store (it is `NodeLocalSnapshot` behind a `DurableSlot`, whose envelope, load policy and write serialisation are already its own), and none for the config plumbing or the subpath export (`yarn lint` and the build cover them). One line was added to the existing pinned-key assertion in `packages/cadre-rn/test/node-local.spec.ts`, which is what stops the new key being renamed silently.

**Two live probes, run by hand and then deleted** (they are not committed; nothing of them is left in the tree). These covered the one link the unit tests cannot: whether a real libp2p address manager reports what the stack match assumes.

- **Probe 1 — rebind.** A real libp2p node on `['/ip4/0.0.0.0/tcp/0/ws', '/ip4/0.0.0.0/tcp/0']` reported eight transport addresses, four interfaces × two stacks, each stack sharing one port. `boundListenPorts` attributed them correctly (`{'/ip4/0.0.0.0/tcp/0/ws': 51386, '/ip4/0.0.0.0/tcp/0': 51387}`), and a second node built from `applyRememberedListenPorts`'s output **immediately after the first stopped** bound both of those ports again. That is the fast-restart worry the plan ticket flagged (`DOWN_MS` defaults to 0), answered on Windows with no bounded re-attempt needed.
- **Probe 2 — the retry predicate against reality.** With one node holding a port, a second asking for it threw `UnsupportedListenAddressesError` whose message carried `listen EADDRINUSE: address already in use 127.0.0.1:51406`. `isListenAddrBindFailure` accepted it on both grounds.

## What is NOT proved here

- **No live strand node is exercised in this suite.** `strand-instance-manager-network-addrs.spec.ts` mocks `createLibp2pNode` with a fake that has no `components`, so `boundTransportAddrs` returns `[]` there and the save path is never reached by any committed test. Its passing does prove the `buildNode` refactor preserved the options shape (listen entries absent when unconfigured, `[]` when explicitly empty, circuit entries appended). The save path's live behaviour rests on probe 1 and on the dependent ticket's scenario.
- **The retry arm's live behaviour is proved only in isolation.** Probe 2 proves the predicate against the real error; what is NOT run anywhere is `createStrandNode`'s second `build(...)` call against a real strand runtime. A reviewer who wants that covered should run the dependent scenario with a port deliberately held.
- **Several strands on one machine** is covered by construction (one entry per strand id) and by nothing else.
- **The hibernation wake** takes the remembered port because there is one build path; verified by inspection only.

## Gaps and findings to carry

- **A machine that configures no listen address and no relay is not covered.** `strandNodeAddrs` returns no `listenAddrs` for that config, so the strand node inherits Optimystic's own default listener — not an entry cadre-core emitted, and therefore with no key to remember a port under. Such a node still moves port on every restart. This was NOT in the plan ticket's edge-case list; I left the keying rule as designed rather than widening it, because substituting cadre-core's `DEFAULT_DIRECT_LISTEN_ADDR` there would change what every such node is built with, and `cadre init` and the Docker image both write a listen address, so the uncovered config is hand-written only. Recorded as a limit in `docs/network/strand-addressing.md` → "Limits and accepted tradeoffs" and as a `NOTE:` at the apply site. **Reviewer's call:** accept the limit, or decide the substitution is worth its blast radius.
- **`docs/network/strand-addressing.md` is now at 5,820 words of the 6,000 the gate allows**, and `docs/cadre/node.md` at 5,915 — this change spent about 51 of that document's 136 words of headroom. Appended as a third arm on the existing `backlog/debt-cadre-node-doc-at-its-word-budget`, with the seam the strand-addressing split would follow (the `## Delegate grants` block). Not re-filed.
- **Tripwire, parked as a `NOTE:` on `PersistentStrandListenPortStore.save`:** every save rewrites the party's whole snapshot. That is why the caller compares before saving — once per strand per build in the steady state, not once per connection as the network state is. If a machine ever hosts enough strands for that to show up, the fix is one slot per strand, the same note the network-state store already carries.
- **`EdgeNodeConfigInputs.strandListenPortStore` is required, not optional**, matching its `strandNetworkStateStore` sibling. That forced fixture lines into `packages/cadre-core/test/edge-node/config.spec.ts` and `packages/reference-app-rn/test/solo-founding.spec.ts`; both are one line each. If a reviewer prefers edge-node inputs to be additive, making it optional is a two-line change.
- **Nothing was changed about redial backoff.** The other side still waits up to five minutes after a long outage before its next round; that stays `backlog/feat-strand-redial-notices-a-peer-coming-back`, which the dependent ticket will annotate.
- **The plan ticket's finding about a lone commit still stands and needed no code.** A commit made with no other holder is delivered by `peer-join-backfill.ts` once a peer connects; nothing here touches it.

## How to exercise it by hand

```bash
# A cadre-cli node: start it, note the strand node's addresses, restart, compare.
DEBUG='sereus:cadre:strand-listen-ports' yarn workspace @serfab/cadre-cli start --config <cfg>
# The state file that carries it, beside the four existing ones:
cat <nodeStateDir>/strand-ports.<partyId>.json
```

The debug namespace prints both halves: `remembering the listen ports it bound: {...}` after a build, and `the remembered listen port(s) for [...] could not be bound` when the retry arm fires.
