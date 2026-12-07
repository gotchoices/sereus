description: A machine that hosts shared workspaces lets the operating system pick each workspace's network port, so nobody can tell a home router in advance which ports to open. Let the operator name a block of ports instead, and have the machine hand one out per workspace and keep it.
architecture: docs/network/strand-addressing.md#a-strand-node-rebinds-the-port-it-last-bound
files: packages/cadre-core/src/strand-listen-ports.ts, packages/cadre-core/src/strand-listen-port-store.ts, packages/cadre-core/src/strand-network-config.ts, packages/cadre-core/src/strand-instance-manager.ts, packages/cadre-core/src/cadre-node.ts, packages/cadre-core/src/types.ts, packages/cadre-cli/src/config/env.ts, packages/cadre-cli/src/config/schema.ts, packages/cadre-cli/src/config/types.ts, packages/cadre-cli/src/server/health.ts, packages/integration-tests/src/scenarios/write-after-always-on-restart.integration.ts, docs/network/strand-addressing.md
difficulty: hard
----

# A strand node takes its direct listen port from a configured block

From the plan of `hosted-strand-nodes-reachable-at-a-stable-external-address` (issue #80). This is the first of four tickets; it changes `@serfab/cadre-core` and `@serfab/cadre-cli` only. The two managers (cadre-host, cadre-provider) consume what this adds; they are separate tickets and nothing here depends on them.

## Why

A machine runs one libp2p node per strand beside its control node. `strand-network-config.ts` rewrites every configured direct listen port to `0`, so the operating system picks each strand node's port. Since `a-strand-node-rebinds-the-listen-port-it-last-used` the node remembers what it was given and asks for it again, so the port is stable — but it is still an arbitrary number nobody knew in advance. A manager that wants those ports reachable from the internet (a UPnP mapping, a router forward, a Docker publish) has to know the numbers *before* the node starts, and it cannot.

So the choice moves: the operator — in practice the manager that writes the child's config — names a contiguous block of ports, and the node hands one out per strand listen entry and keeps it. The existing remembered-port store becomes the record of which block port belongs to which strand.

## What this adds

### `network.strandPortRange`

One new `NetworkConfig` field:

```ts
/** Inclusive port range this machine's strand nodes take their direct listen ports from. */
strandPortRange?: { start: number; end: number };
```

Omitted — today's behaviour exactly: every direct listen entry of a strand node is zeroed and the operating system picks. Present: each direct listen entry of each strand gets one port out of the range, kept across restart, hibernation wake and process restart.

Validated where the rest of `network` is, fail-fast at node start, naming the field:

- `start` and `end` integers in 1..65535, `end >= start`.
- The range must not contain any fixed port named in `network.listenAddrs`. The control node binds those first, so a strand node handed one would collide; refuse at start naming both the range and the offending listen entry rather than letting one strand fail to bind.

cadre-cli reaches it through two environment variables, one per leaf, the way `roles.*` does — so a launcher that overrides one need not restate the other, and each leaf keeps its own attribution when the validator rejects it:

- `CADRE_STRAND_PORT_START` to `network.strandPortRange.start`, kind `number`
- `CADRE_STRAND_PORT_END` to `network.strandPortRange.end`, kind `number`

### `strand-port-block.ts` — the assignment rules

A new cadre-core module beside `strand-listen-ports.ts`, pure and testable without a node, holding the resolution of the config field and the assignment rule:

```ts
export interface StrandPortRange { readonly start: number; readonly end: number }

/** Resolve and validate `network.strandPortRange`; throws naming the field. */
export function resolveStrandPortRange(network: NetworkConfig | undefined): StrandPortRange | undefined;

/** The port to ask for, per zeroed listen entry, for one strand. */
export function assignStrandPorts(args: {
  strandId: string;
  /** The zeroed direct listen entries from `strandNodeAddrs` (circuit entries excluded). */
  zeroedListenAddrs: readonly string[];
  /** This strand's persisted entry -> port map, from the listen-port store. */
  remembered: Readonly<Record<string, number>> | undefined;
  /** Every port claimed by another strand — persisted, or reserved by a build in flight. */
  claimed: ReadonlySet<number>;
  range: StrandPortRange;
}): Readonly<Record<string, number>>;
```

`assignStrandPorts` returns the map that is then handed to the existing `applyRememberedListenPorts`, so the whole substitution-and-retry path stays where it is. Per entry, in this order:

1. **A persisted port inside the range** — ask for it again. This is the steady state: the strand keeps its port.
2. **Otherwise, the lowest port in the range that nothing else claims** — a strand being started for the first time.
3. **Otherwise, a persisted port outside the range** — the range is full, so the strand keeps the port it had rather than churning its address. A port lands outside the range when the range was changed, or when a bind failed and the node fell back (below).
4. **Otherwise, nothing** — the entry is left zeroed and the operating system picks. The strand runs; it is simply not at a port the manager can open.

Rule 2 before rule 3 is deliberate: a strand whose persisted port is outside the range moves back into it as soon as the range has room, so a block the operator enlarges heals the strands that missed out. Rule 3 only fires while the range is full, which bounds the churn.

### An in-process claim ledger

Two strands starting at the same moment must not be handed the same port, and the persisted store does not know about a port assigned a moment ago whose node has not bound yet. So the module also carries a small ledger the strand manager owns:

```ts
export class StrandPortLedger {
  /** Ports reserved for a strand whose build is in flight or whose node is running. */
  claim(strandId: string, ports: readonly number[]): void;
  /** Released on build failure, on teardown that forgets the strand. */
  release(strandId: string): void;
  /** Every port claimed for a strand other than `strandId`. */
  claimedByOthers(strandId: string): ReadonlySet<number>;
}
```

Claimed synchronously at assignment time, inside the window that already contains no `await`, so two concurrent `startStrand` calls cannot collide.

### Enumerating the store

`assignStrandPorts` needs every port already persisted for another strand, and `StrandListenPortStore` today only has `load(strandId)`. Add one method to the interface and both implementations:

```ts
/** Every strand's persisted ports: strand id -> that strand's entry -> port map. A fresh copy. */
entries(): ReadonlyMap<string, StrandListenPorts>;
```

`PersistentStrandListenPortStore` already has what it needs — `NodeLocalSnapshot.entrySnapshot()`. `MemoryStrandListenPortStore` copies its map.

Note what the claim set then means: a port is claimed for as long as the node serves the strand, running or hibernating, because the store entry is dropped only by `unpublishStrand`, `forgetJoinedStrand` and the node's own revocation. So **the range bounds how many strands this machine can be reachable for, not how many it can run at once.** That is the property a manager needs — a hibernating strand keeps its port, so the address it published still works when it wakes — and it is what makes the range size an operator-visible number. Say so in the docs.

### The bind-failure fallback already exists

An assigned port another process has taken since fails the build on its listen address, and `StrandInstanceManager.createStrandNode` already rebuilds once on the zeroed entries for exactly that case (`isListenAddrBindFailure`). An assigned port is `applied` in the same sense a remembered one is, so that path is reused unchanged: the node comes up on an operating-system port, `rememberBoundListenPorts` persists it, rule 1 above no longer matches it, and rule 2 moves it back into the range on the next build if the range has room.

### Reporting the ports

A manager cannot open a port it cannot see, so the ports have to leave the process. Two additions:

**cadre-core.** `StrandInstanceManager` caches the direct listen ports each running strand node bound — it already computes them at build time for `rememberBoundListenPorts` — and drops the entry when the strand stops or hibernates. `CadreNode` exposes one accessor:

```ts
/** What a manager needs to make this node's strands reachable. */
strandPortReport(): {
  /** Direct listen ports the running strand nodes have bound, sorted. */
  bound: number[];
  /** Ports claimed for a strand this node serves (running or hibernating) that lie in the configured range, sorted. */
  claimed: number[];
  /** How many strand listen entries sit outside the configured range — the range had no room for them. */
  outOfRange: number;
};
```

With no range configured, `bound` is still filled (it is a fact about the node), `claimed` is empty and `outOfRange` is `0`.

**cadre-cli.** `HealthStatus.node` gains `strandPorts: { bound: number[]; claimed: number[]; outOfRange: number }`, straight from that accessor, and `MetricsData` gains `cadre_strand_ports_bound` and `cadre_strand_ports_out_of_range` beside the existing strand counts. `/status` is the one window a manager has onto a child it runs, so this is where cadre-host reads the numbers (ticket `cadre-host-makes-strand-ports-reachable-from-outside`).

## Edge cases & interactions

- **Two strands starting concurrently** get distinct ports — the ledger claims synchronously at assignment. Verified by a test on the ledger.
- **A range with less room than one strand needs.** A strand with a TCP and a WebSocket listen entry needs two ports. A range with one free port gives the first entry a range port and leaves the second zeroed; `outOfRange` counts it. No refusal. Verified by the assignment-rule test.
- **The range full.** Rules 3 and 4: the strand keeps a persisted out-of-range port, or takes an operating-system port. The strand always starts. Verified by the assignment-rule test.
- **A range overlapping a configured `listenAddrs` port** refuses node start naming both. Verified by a test.
- **An ambiguous listen-entry stack.** When two direct entries share a protocol stack, `boundListenPorts` already remembers nothing for that strand, so the strand re-assigns from the range on every build and its address moves per restart. A pre-existing limitation of that configuration (`strand-listen-ports.ts` module doc); nothing new to add in code, but the docs' limits section should say that a strand in that state gets no stable port even with a range. By inspection.
- **`/wss` listen entries.** Already noted in `strand-listen-ports.ts`: a `/wss` entry never matches its own bound address, so nothing is remembered for it. An assigned port *is* substituted into such an entry (the substitution keys on the zeroed entry string, which does match) and the node binds it, but nothing is persisted, so the next build re-assigns and may pick a different port. Add this to the existing `NOTE:` at that site rather than writing a separate note; nothing in the repo gives that listener a certificate today.
- **Hibernation.** A hibernating strand's node is stopped, so its port is not bound — but the store entry and the ledger claim stay, so a wake rebinds the same port. The ledger must **not** release on hibernate. By inspection of the hibernate path.
- **`forget`.** `unpublishStrand`, `forgetJoinedStrand` and revocation already call `store.forget(strandId)`; each must also `ledger.release(strandId)`, or a republished strand id cannot reclaim its own port. By inspection, at the three call sites.
- **Build failure after assignment.** `releaseRuntime` must release the ledger claim, like every other runtime component it tears down. By inspection.
- **A relay-only node** has no direct listen entry, so `assignStrandPorts` returns nothing and the range is unused. By inspection: `zeroedListenAddrs` is already filtered of circuit entries by `localPortStack`.
- **An explicitly empty `listenAddrs`** — a device that names no listener of its own — stays empty. A range must never resurrect a direct listener that was opted out of. By inspection.
- **Nothing here is trust-bearing.** A port is a hint about this machine's own listener, as the store's module doc already says; a peer that dials still authenticates by peer id.

## Tests

Three new unit specs on the pure module, plus one assertion added to an existing scenario. Nothing for the config-field wiring, the `/status` field or the environment mapping — the types and `config-check` already enforce those.

- `assignStrandPorts` rule table: persisted-in-range reused; a fresh entry takes the lowest free port; another strand's claim is skipped; a full range keeps a persisted out-of-range port; a full range with nothing persisted leaves the entry zeroed; a range with room moves an out-of-range port back in.
- `StrandPortLedger`: a claim is visible to another strand at once, is gone after `release`, and a strand does not see its own claim.
- `resolveStrandPortRange` refuses a range that contains a fixed `listenAddrs` port, and an inverted or out-of-bounds range, naming the field in each message.
- `packages/integration-tests/src/scenarios/write-after-always-on-restart.integration.ts` already restarts an always-on node and asserts its strand node rebinds the port it last bound. Give its node fixture a `strandPortRange` and add one assertion that the rebound port lies inside it. Do not add a new scenario: the restart path is the same one.

## TODO

- Add `network.strandPortRange` to `NetworkConfig` in `packages/cadre-core/src/types.ts` with its doc comment, and to cadre-cli's `config/types.ts` and `config/schema.ts` (an `objectOf` with two integer leaves, refined for `end >= start` and for the `listenAddrs` overlap).
- Add `CADRE_STRAND_PORT_START` and `CADRE_STRAND_PORT_END` to `ENV_MAPPINGS` in `packages/cadre-cli/src/config/env.ts`.
- Write `packages/cadre-core/src/strand-port-block.ts`: `StrandPortRange`, `resolveStrandPortRange`, `assignStrandPorts`, `StrandPortLedger`. Export from the package index beside the listen-port exports.
- Add `entries()` to `StrandListenPortStore` and both implementations.
- Wire it in `StrandInstanceManager.buildStrandRuntime`: resolve the range once, build the claim set from `store.entries()` plus `ledger.claimedByOthers(strandId)`, call `assignStrandPorts`, merge its result over the strand's persisted map, hand that to `applyRememberedListenPorts`, and claim the assigned ports in the ledger before the build.
- Release the ledger claim in `releaseRuntime` and at the three `store.forget` call sites.
- Cache each running strand node's bound direct ports in the manager; clear on stop and on hibernate.
- Add `CadreNode.strandPortReport()`.
- Add `node.strandPorts` to `HealthStatus` and the two metrics to `MetricsData` in `packages/cadre-cli/src/server/health.ts`.
- Write the three unit specs and extend the integration scenario's fixture and assertion.
- Docs: `docs/network/strand-addressing.md` — rewrite "A strand node rebinds the port it last bound" so the port is the configured range's where one is set and the operating system's otherwise; state that the range bounds how many strands the machine can be reachable for; add the two limits (ambiguous stack, `/wss`) to that document's "Limits and accepted tradeoffs". Also fix the last paragraph of "A node's own public address", which today says a strand node's port is not forwardable and that a relay reservation is the route — with a range it is forwardable, and a relay becomes the fallback for a machine that cannot get a forwarded port at all (`feat-cadre-host-children-reserve-on-a-relay`).
- `packages/cadre-cli/README.md`: the two new environment variables and the config field, in the reference.
- Run `yarn lint`, `yarn workspace @serfab/cadre-core test`, `yarn workspace @serfab/cadre-cli test`, and the one integration scenario.
