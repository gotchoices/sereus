----
description: Right after one of a shared workspace's machines restarts, there is a short period in which it will talk to anyone, because it has not yet re-read the list of who belongs. Remember the last list across restarts so that period disappears.
prereq: strand-closed-admission-is-an-allowlist
architecture: docs/strands/admission.md
files: packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-instance-manager.ts, docs/strands/admission.md
tradeoffs: The window is already short and only reachable by a peer that dials during it, while persisting the set adds a second place the admission answer can come from — one that can be stale, tampered with on disk, or wrong after the machine was removed from the strand while it was off.
----

# A machine's admission list should survive its restart

A closed strand's machine decides who to serve from a snapshot of its own membership rows (`strand-revocation-enforcer.ts`). The snapshot is read through the strand's Quereus database, and that database cannot be built without reading blocks from the strand's other machines — so on every launch and every wake from hibernation there is an interval in which the machine holds no evidence about anybody. Ticket `strand-closed-admission-is-an-allowlist` settled that the machine admits every peer during that interval, because refusing on no evidence would refuse the strand's own cohort and the machine would never start.

The interval is one per launch and is logged, and `docs/strands/admission.md` → "Limits and accepted tradeoffs" records it. What would close it for the common case — a machine restarting on a strand it has served before — is remembering the last set it derived and starting from that instead of from nothing. A first-ever launch of a machine on a strand would still have the window; there is nothing to remember yet.

## What makes this worth doing

A machine serving an invitation-only workspace is usually an always-on node that an app restarts for an update, a crash or a config change. The reported attack (`gotchoices/sereus#69`) needs only the strand id and that machine's address, both of which a former member keeps forever. So the window is not merely theoretical for an attacker who is willing to retry: it reopens on a schedule the attacker can often observe.

## What it would have to get right

- **Where the set lives.** It is per (machine, strand) and it is not a secret, but it is an authority input, so it belongs wherever the node already keeps per-strand local state rather than in a new store of its own.
- **Staleness.** A set remembered from before the machine was off for a week can admit a party that has since been removed. Removal is still enforced by the deny set, which is derived from the same read, so the remembered set must not be allowed to admit a peer the live snapshot revokes once that read lands — and the remembered set must be replaced, not merged, by the first successful read.
- **A machine that was itself removed while it was off.** It will admit its former co-members from the remembered set and be refused by all of them. Harmless, but the behaviour should be stated.
- **Tampering.** A set an attacker can edit on disk is an admission grant an attacker can write. Decide whether that matters given that the same storage already holds the strand's read secret and the party's membership key unencrypted (`docs/strands/keys.md` → "Accepted residual risk"), and say so either way.
- **What counts as the first successful read.** Replacing the remembered set with whatever the first non-throwing read returns discards a good set when that read returns nothing at all — which on a closed strand means the rows could not be seen, not that the strand has no members. `debt-admission-snapshot-latches-ready-on-an-empty-membership-read` is that finding on its own; whichever of the two lands first has to agree with the other about which reads are allowed to replace a set.
- **Whether the window is worth the second source of truth at all.** A maintainer may reasonably decide the logged launch window is the cheaper answer and close this. If so, record that decision at the site as an accepted tradeoff rather than deleting the ticket.
