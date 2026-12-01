description: A self-hosted machine that is switched between "behind a router" and "has its own public address" can leave the nodes already running with the wrong idea of where the machine is reachable, so a shared database either stays stuck syncing or advertises an address nobody can dial, until someone restarts those nodes by hand.
architecture: docs/hosting/cadre-host.md#the-declared-host-every-node-inherits
files: packages/cadre-host/src/orchestrator/host-process-orchestrator.ts, packages/cadre-host/src/orchestrator/types.ts, packages/cadre-host/src/orchestrator/state-store.ts, packages/cadre-host/src/nat/address-watch.ts, packages/cadre-host/src/nat/nat-service.ts
repro: static
severity: edge-case
likelihood: unusual
tradeoffs: The wrong state clears itself the next time the node restarts, and an operator changing the network mode is likely to be watching and can restart by hand, so this may not be worth another field threaded through the node record and its on-disk state.
----

# A hosted node keeps the declared host it started with

## What happens

cadre-host runs each hosted node as a child process and hands it two things that say where this machine can be reached from the internet:

- the **two fixed addresses** the host maps for that node (its `CADRE_APPEND_ANNOUNCE_ADDRS`), and
- the **host with no port in it** that every node inside the child expands against whatever port it bound itself (its `CADRE_PUBLIC_HOSTS`), which is what makes a strand's own node reachable.

A child only reads both at start, so when the machine's situation changes cadre-host restarts the node. It decides whether a restart is due by comparing the first of the two against what it would hand out now — and nothing records or compares the second. So a change that moves only the second one reaches nothing that is already running.

The case that does this is the `network` setting moving between `lan` and `public` (by hand, or because `auto` re-read the interfaces and the machine gained or lost a public address). The declared host is passed in `public` mode and withheld in `lan` mode, deliberately; the two fixed addresses, however, can come out byte-identical in both modes, because a router forward or a UPnP mapping commonly uses the same port number on both sides. When they match, no restart happens:

- **`lan` → `public`:** the running nodes never learn the declared host, so the strands they serve stay unreachable from another party — the symptom the machine was switched to `public` to fix.
- **`public` → `lan`:** the running nodes keep advertising the declared host, which is exactly the address the `lan` rule exists to withhold, so other parties spend dial attempts on a port that is not forwarded.

Either way it clears on the next restart of that node, and nothing else is damaged.

## Expected behaviour

A node that is running with a different declared host from the one cadre-host would give it now is restarted, on the same terms and the same rate limit as a node whose mapped addresses went stale.

## The shape worth asking for

The narrow fix is a second comparison. The better one is an invariant, because the gap is not specific to this one value: **every address-shaped thing a child is spawned with should be recorded on that child's node record and compared by the staleness check that restarts it.** Today the record carries one of the two, so the check can only ever see one of the two, and the next such value added will be forgotten in the same way.

Whatever shape it takes should keep what is already true: the comparison is a cheap set comparison made on the host's regular pass, a restart is rate-limited per node, and a node that is not running is left alone.

## Where it was found

Reviewing `ticket(implement): strand-nodes-advertise-the-machine-public-address`, which added the declared host. Not a regression in it — the value simply joined a record that only ever held the other one.
