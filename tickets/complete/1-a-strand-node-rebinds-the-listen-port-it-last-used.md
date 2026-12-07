description: A machine that shares a workspace picked a new network port for that workspace every restart, so the people it shares with kept dialling the old one. Each workspace now comes back on the port it last used.
architecture: docs/network/strand-addressing.md
files:
  - packages/cadre-core/src/strand-listen-ports.ts (new; `applyRememberedListenPorts`, `boundListenPorts`, `sameListenPorts`, `isListenAddrBindFailure`, `isListenPort`, `localPortStack`)
  - packages/cadre-core/src/strand-listen-port-store.ts (new; `MemoryStrandListenPortStore`, `PersistentStrandListenPortStore`)
  - packages/cadre-core/src/strand-listen-port-store-file.ts (new; `FileStrandListenPortStore`, subpath `@serfab/cadre-core/strand-listen-port-store-file`)
  - packages/cadre-core/src/strand-instance-manager.ts (`buildStrandRuntime`, `createStrandNode`, `rememberBoundListenPorts`, `StartStrandConfig.listenPorts`)
  - packages/cadre-core/src/public-address.ts (`boundTransportAddrs`, `transportAddrs`)
  - packages/cadre-core/src/cadre-node.ts (`strandListenPortStore`, `initializeStrandListenPortStore`, `getStrandListenPortStore`, `forgetStrandPeers`)
  - packages/cadre-core/src/types.ts (`CadreNodeConfig.strandListenPorts`), packages/cadre-core/src/index.ts, packages/cadre-core/package.json
  - packages/cadre-core/src/edge-node/{node-local,config,edge-node,dissolve,index}.ts (`strandListenPortsKvKey`, `EdgeNodeConfigInputs.strandListenPortStore`)
  - packages/cadre-cli/src/commands/start-node.ts (`openNodeStores`), packages/cadre-cli/README.md
  - packages/cadre-rn/src/node-local.ts
  - packages/cadre-core/test/strand-listen-ports.spec.ts (new), packages/cadre-core/test/strand-instance-manager-network-addrs.spec.ts
  - docs/network/strand-addressing.md, docs/cadre/node.md, docs/platforms/{react-native,nativescript,browser}.md
----

# What landed

A strand node asks for the direct listen port it last bound instead of taking a fresh operating-system-assigned one on every build, so every address another party already holds for it — the record FRET forwarded, the list a formation carried, the table the saved network state restores — keeps naming the place it is actually at.

Three pure rules in `strand-listen-ports.ts`, so they are testable without a node and `strand-network-config.ts` stays the pure derivation it was: a remembered port is substituted back into the **zeroed** listen entry that asked for it; a bound address is attributed to a listen entry by its **protocol-name stack** (`ip4/tcp/ws`) rather than its host, because one entry on `0.0.0.0` reports one address per interface and they share a port; and a refused listen address is told from any other build failure, which is what arms one rebuild on the zeroed entries. Two entries sharing a stack remember nothing for that strand rather than guessing by order.

The record is node-local and never replicated, one slot per party keyed by strand id, built like `strand-network-state.ts`: an in-memory default (so a node that injects nothing behaves exactly as it did before), a `DurableSlot`-backed persistent store, and a Node file backend behind its own subpath. `cadre-cli start` opens `strand-ports.<partyId>.json` in the node's state directory; the edge node opens the same record under a new node-local key and deletes it on dissolve. A strand's ports are forgotten wherever its saved network state is.

`buildStrandRuntime`'s node options became a `buildNode(entries)` closure so the build can be retried once on the zeroed entries, and the bound ports are saved beside the existing `vouchPublicAddrs` call, only when they differ from the ones already held. `public-address.ts` grew an exported `boundTransportAddrs` so the one reach past the `Libp2p` interface for bound addresses has a single home.

The implement stage's own gaps are listed in its handoff and are carried forward below. The end-to-end proof is the dependent ticket `a-write-after-the-always-on-machine-restarts-reaches-it`, still in `implement/`; nothing in this change is proved by a live strand node, and that was deliberate.

# Review findings

## Checked

Read the implement diff (`ticket(implement): a-strand-node-rebinds-the-listen-port-it-last-used`) before the handoff summary.

**The keying rules, against reality rather than against the tests.** Confirmed `strandNodeAddrs`'s output and the two consumers of it agree on the exact strings: `ephemeralPortListenAddr` passes an entry whose port is already `0` through unchanged and normalizes one it rewrites, and both `/ip4/0.0.0.0/tcp/0` spellings come out identical, so the key a port is saved under is the key the next build looks it up by. Checked every listen shape this repo accepts (`relay-addrs.ts` → `resolveTransportOptions`: tcp including `/unix/<path>`, `/ws`, `/wss`, `/p2p-circuit`, `/webrtc`) against `localPortStack` by parsing each with `@multiformats/multiaddr`: the port-less shapes (`/unix`, `/webrtc`, `/p2p-circuit`) are correctly skipped, and the circuit and `/p2p/…` exclusions match what libp2p reports for a relay reservation. One shape does not match its own bound address — see the tripwire below.

**The one-shot rebuild, including what the first failed attempt leaves behind.** The code comment claims "libp2p stops whatever it started before throwing"; verified in `libp2p/dist/src/libp2p.js` — `start()` catches, forces `status` to `'started'`, awaits `this.stop()` and rethrows, so no listener survives. Also read `createLibp2pNodeBase` from its first line to `await createLibp2p(...)` looking for anything acquired before the throw that a second build would conflict with or leak: nothing in that span arms a timer, opens a handle or takes a lock (`StoragePressure`'s constructor only stores its deps), the storage and relay-server objects it is handed are reused rather than re-opened, and `strandNetworkStatePersistence` only re-reads a generation counter. The retry is safe; its cost is one repeated construction.

**The save path's narrowness.** `boundListenPorts` returning `undefined` leaves the previously held map in place rather than clearing it — correct, since the surviving entries' ports are still the right ones. A partially-bound node (if libp2p's fault tolerance were ever relaxed from its FATAL_ALL default) self-heals, because the whole map is replaced by what was actually bound and the lost entry gets a fresh port next build. `sameListenPorts` discriminates both directions of a length mismatch. A persisted `ports: {}` is accepted and applies nothing, and `Object.fromEntries` makes a `__proto__` key an own property rather than a prototype, so a damaged record cannot do anything but be ignored.

**Wiring completeness.** Grepped every site that injects or enumerates the sibling `strandNetworkState` store: `cadre-cli` (file), `edge-node` (persistent, plus the dissolve key list), `buildEdgeNodeConfig` and its one re-export (`cadre-rn`'s `buildPhoneNodeConfig`, reached by `createPhoneNode` through `createEdgeNode`, so no app-facing gap), and the integration-test harness. `forgetStrandPeers` has exactly three callers — unpublish, forget-joined-strand, self-revocation — and hibernation is correctly not one of them, so a quiesced strand keeps its port. Nothing in `cadre-host`, `cadre-provider`, `ops/` or `scripts/` enumerates the node-local file set.

**Gates.** `yarn lint` (ESLint + `check:docs`, 75 files), `yarn build`, `yarn typecheck` (all workspaces, including the vitest and test-file coverage checks and the stale-build guard wiring): clean. `yarn workspace @serfab/cadre-core test`: **207 files, 2,815 passed, 1 skipped** — the skip is the pre-existing one, and the count is the implement stage's 2,812 plus the three tests added below. `@serfab/cadre-rn` (146) and `@serfab/cadre-cli` (298 + the same pre-existing skip) also green. No pre-existing failure surfaced, so `tickets/.pre-existing-error.md` was not written.

## Found and fixed in this pass

- **Three per-platform record lists were not updated.** `docs/cadre/node.md` gained the new record, but the three documents that enumerate where each node-local record lives on each platform did not: the table in `docs/platforms/react-native.md`, the SQLite `kv` prose list in `docs/platforms/nativescript.md`, and the IndexedDB prose list in `docs/platforms/browser.md`. Each now names `strand-ports.<partyId>` beside `strand-network.<partyId>`. This is the record's actual home on the three platforms whose `node-local.ts` the change touched, so leaving it out was the one place a reader looking for the file would not have found it.

- **The 1–65535 rule was written twice, 60 lines apart, in the two halves of one feature.** `strand-listen-ports.ts` had a private `isPort` and `strand-listen-port-store.ts`'s `acceptEntry` inlined the same comparison. The two must agree or a persisted value can pass the load and then be dropped in silence at the apply. Now one exported `isListenPort` type guard, used by both, documented as being shared for that reason. (The same comparison appears a dozen more times across `cadre-cli`, `cadre-host` and `cadre-provider`; those are separate packages validating operator input and were deliberately left alone.)

- **The module doc listed three exports where there are five.** `sameListenPorts` (pre-existing) and now `isListenPort` were not in it. Corrected, so the doc's inventory matches the module's surface.

- **One limits bullet understated who takes the port.** `docs/network/strand-addressing.md` attributed a lost port to "another program". A remembered port is one the operating system assigned out of its ephemeral range, so the likeliest taker is an outbound connection made by this machine itself while the strand node was down. The bullet now says that; the behaviour it describes is unchanged and correct.

## Tests: added three, cut none

The implement stage's eleven cases in `strand-listen-ports.spec.ts` each pin a named rule with real branching behind it — the zeroed-entry key, the protocol-stack attribution, the ambiguity refusal, the persisted-value check, and the retry predicate's three arms. Nothing there restates the implementation or verifies a mock, so nothing was cut.

Two contracts were left unverified, both at the seam between the rules and the manager, and both are exactly where a later refactor breaks the feature while every rule still passes. `strand-instance-manager-network-addrs.spec.ts`'s fake node had no `components`, so `boundTransportAddrs` returned `[]` there and the save path was unreachable by any committed test. Its fake now carries the address-manager seam `public-address.ts` reads, reporting an array that is **empty by default** — so every existing assertion in that file sees exactly the node it saw before — and two cases were added:

- **the remembered port reaches the node that is built**, not just the derivation;
- **the rebuild fires once on the zeroed entries and the fresh port is saved under the zeroed entry.** That one scenario is the only one that tells the keying rule apart: saving under the entries the node was *built* with would file the port as `/ip4/0.0.0.0/tcp/51386`, a key no later build can look up, and `strand-listen-ports.ts`'s own rules would still all pass.

Both were confirmed non-vacuous by mutation: passing `undefined` where `buildStrandRuntime` passes the applied ports fails both and leaves the other ten cases green.

One case was added to `strand-listen-ports.spec.ts`: a relay-configured node's listen list carries the same bare `/p2p-circuit` string once per relay, deliberately un-deduplicated, and the ambiguity guard must not fire on them. That is the production shape for any machine with two relays, and an over-eager clash guard would silently cost it the whole feature.

## Tripwires parked at their sites

- **`/wss` never matches its own bound address** (`NOTE:` on `localPortStack`). The stack is compared verbatim and `/wss` is a distinct protocol name from `/tls/ws`, which is what libp2p's WebSocket listener reports for a secure listener — so a `/…/tcp/<port>/wss` listen entry remembers no port, silently. Harmless today and therefore a tripwire rather than a defect: nothing in this repo gives that listener a certificate (`webSockets()` is constructed with no `https` options anywhere), so a `/wss` strand listener serves no peer either way. The note says what to do if TLS options are ever plumbed through — fold `wss` into `tls/ws`, or key on `listenTransportKind` instead of the raw names.

- **Every save rewrites the party's whole snapshot** (`NOTE:` on `PersistentStrandListenPortStore.save`, from the implement stage). Kept as written: the caller's compare-before-save makes it once per strand per build in the steady state, and the fix if it ever matters is one slot per strand, the same note the network-state store already carries.

## Weighed and left as they are

- **A machine that configures neither a listen address nor a relay is not covered.** `strandNodeAddrs` emits no `listenAddrs` for that config, the node inherits db-p2p's own default listener, and an entry cadre-core never emitted has no key to remember a port under; such a node still moves port on every restart. The implement stage asked the reviewer to decide between accepting this and substituting `DEFAULT_DIRECT_LISTEN_ADDR`. **Accepted as a limit.** Substituting there would change what every such node is built with — it would make cadre-core emit a listen entry where it currently omits the option, which also moves the transport and `wsPort` derivation off db-p2p's defaults — and both `cadre init` and the Docker image write a listen address, so the uncovered config is hand-written only. Already recorded in the document's "Limits and accepted tradeoffs" and as a `NOTE:` at the apply site; the document is the canonical home per the documentation rules, so nothing was added.

- **`EdgeNodeConfigInputs.strandListenPortStore` stays required.** It matches its `strandNetworkStateStore` sibling, and required means a new platform cannot silently lose port stability. The cost is two fixture lines, one each in `edge-node/config.spec.ts` and `reference-app-rn/test/solo-founding.spec.ts`.

- **Document size: no new ticket.** `docs/network/strand-addressing.md` is at **5,850** of the 6,000 words the gate allows (the implement stage left it at 5,820; the limits-bullet rewrite above added 30) and `docs/cadre/node.md` at **5,915**. Both measured with the gate's own counting. The implement stage appended this as a third arm on `backlog/debt-cadre-node-doc-at-its-word-budget`, naming the `## Delegate grants` block as the seam a strand-addressing split would follow; that arm's figure for strand-addressing was corrected to 5,850 rather than a second ticket being filed.

- **Redial backoff is untouched.** The other side still waits up to five minutes after a long outage before its next round. That remains `backlog/feat-strand-redial-notices-a-peer-coming-back`, which the dependent ticket will annotate.

## Not proved here, and whose job it is

- **No live strand node is exercised in the cadre-core suite.** The manager-level cases added above cover the apply, the rebuild and the save against a fake node; what no committed test runs is a real libp2p node rebinding a real port. The implement stage ran two hand probes for that and deleted them (nothing of them is in the tree): a real node on `['/ip4/0.0.0.0/tcp/0/ws', '/ip4/0.0.0.0/tcp/0']` reported eight transport addresses, four interfaces × two stacks sharing one port each, which `boundListenPorts` attributed correctly, and a second node built from the applied output rebound both ports immediately after the first stopped; and a node asking for a held port threw `UnsupportedListenAddressesError` carrying `listen EADDRINUSE`, which the predicate accepted on both grounds. Those are reports, not artifacts — the end-to-end proof is the dependent ticket.

- **Several strands on one machine** is covered by construction (one entry per strand id) and by nothing else, as the plan ticket asked.

- **The hibernation wake** takes the remembered port because there is one build path and the launch config retains the store; verified by inspection, and `forgetStrandPeers` was confirmed not to run on quiesce.

- **The integration harness has no listen-port knob yet.** `controlNodeConfig` in `packages/integration-tests/src/harness/node-fixtures.ts` takes an optional `strandNetworkStateStore` and no equivalent for this record. The dependent ticket already lists adding it as its first harness task, so nothing was filed.
