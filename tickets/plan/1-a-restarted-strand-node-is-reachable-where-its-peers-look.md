description: When a shared workspace's always-on machine restarts, its workspace node comes back on a different network port, and a guest that can only be reached through a relay keeps dialling the old port. The guest's next messages are saved only on the guest and never reach anyone else, with no error. A restarted machine must be found again, and a message nobody else holds must reach the others once they are reachable.
architecture: docs/network/strand-addressing.md
files: packages/cadre-core/src/strand-network-config.ts (strand listen entries; OS-chosen ports), packages/cadre-core/src/strand-peer-redial.ts (`StrandPeerRedial`, `STRAND_REDIAL_MAX_BACKOFF_MS`, which addresses a round dials), packages/cadre-core/src/strand-addr-protocol.ts (resolving a strand's addresses through a party's control node), packages/cadre-core/src/strand-instance-manager.ts (`releaseRuntime` / wake rebuild the strand's libp2p node), packages/cadre-core/src/node-local-snapshot.ts (what a node keeps across restarts), packages/integration-tests/src/scenarios/write-after-always-on-restart.integration.ts (PR #78), docs/network/strand-addressing.md, docs/strands/writes.md
----

**From [PR #78](https://github.com/gotchoices/sereus/pull/78)** (sereus-chat). It adds `write-after-always-on-restart.integration.ts`, which reproduces this in-process, and reports the same thing against a real cadre-host 2.1.0 node. Related: [#80](https://github.com/gotchoices/sereus/issues/80), on stable strand ports behind NAT (`blocked/decide-strand-reachability-behind-a-home-router`). Absorb `backlog/feat-strand-redial-notices-a-peer-coming-back`, the redial-backoff half of the same symptom, if planning's fix covers it; otherwise leave it parked.

## What happens

- **Setup:** a closed strand whose only other live member is the inviter's always-on machine, in public mode (direct addresses, no relay reservation, as cadre-host runs a node). The joiner is relay-only.
- **After the always-on machine restarts,** its strand node listens on a new OS-chosen port (for example `…/tcp/65052/ws` before, `…/tcp/65082/ws` after). Hibernation wake does the same, since `releaseRuntime` stops the strand's libp2p node and waking builds a new one.
- **The joiner redials the old port only:** 3 rounds in 100 s, spaced 21.5, 43 and 86 s, never resolving the new address.
- **The always-on machine cannot dial the relay-only joiner,** because it has no relay.
- **The joiner's copy stays `active` with 0 peers.** Its writes commit at once with no other holder (`heldElsewhere` never fires), and nothing forwards them later. The returning inviter gets every earlier message but not those.

Measured: in public mode, m2 was not held elsewhere within 60–150 s in about 11 of 12 runs (`it.fails`). With a relay reservation on the always-on machine, it was held within 2–4 s in every run. Against a VPS cadre-host node, 4 of 8 runs lost the write this way, still missing after 5 minutes.

## Two defects, both needed

1. **Findability.** A restarted or woken strand node must be reachable at an address its peers will try, by either of:
   - **Stable ports:** keep each strand's listen port across restarts and wakes (persisted per strand in node-local state, falling back to a new port only on `EADDRINUSE`). This is also the base #80's port-block direction would build on.
   - **Re-resolve before redialling:** when a round to a member's known addresses fails, ask that party's control node, whose port is fixed, for the strand's current addresses (`strand-addr`) before backing off. This works with any port policy, but needs the asker to be authorized for that strand at the control node.

   Planning picks one, or both: stable ports for the common case and re-resolution as the fallback. Then it records why.

2. **Delivery of a commit nobody else holds.** Even with findability fixed, a commit that returned with no other holder must reach the cohort once one is reachable. In online mode, either push it when a member reconnects, or refuse it as "held only here" in the way offline mode reports it. Check `docs/strands/writes.md` for what the online/offline contract already promises. The deciding question is whether this is a gap in that contract or a bug against it.

## For planning

PR #78's scenario is the proof: merge it or adopt its fixture, and turn its `it.fails` into a passing case. Its knobs (`RESTART_ROUNDS`, `HELD_MS`, `DOWN_MS`, `LINK_MS`, `BUSY`, `FORGET_NETWORK=1`) cover the profiles to verify. Name the edge cases: a port already taken on restart, a wake while the joiner is mid-redial, a joiner that is itself restarted, several strands on one machine, and the hibernation wake path as well as process restart. Each implement ticket's review must run that integration scenario, not only the package suite.
