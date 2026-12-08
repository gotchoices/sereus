description: When an app's shared workspace moves to a new party, the new party's always-on machine sometimes never receives the workspace's data, because it never learns where the other machine's copy of the workspace is listening. It fails the 2.1.1 release gate about a third of the time, and predates the work since 2.1.0.
architecture: docs/network/strand-addressing.md#asked-again-while-the-strand-runs
files: packages/integration-tests/src/scenarios/strand-moves-between-cadres.integration.ts, packages/cadre-core/src/cadre-node.ts (refreshStrandPeerAddrs, askSiblingsForStrandAddrs, armReconcileWake, launch seed), packages/cadre-core/src/strand-addr-protocol.ts (nextStrandAddrAsk, StrandAddrService), packages/cadre-core/src/strand-peer-redial.ts (knownMembers, partyMachines)
----

Found by the 2.1.1 release gate on 2026-12-08 (`tickets/.logs/release-gate-2026-12-08.check.log`). The only failure: `strand-moves-between-cadres.integration.ts` → "the other member keeps syncing and the new cadre's always-on machine hosts them".

## Symptom

`expectReplicaOnM` for the **second** strand, T, times out after 60 s with every block absent from M's store. The gap shape never changes: one shape logged, nothing after. Strand S, checked just before, is covered on the first poll in every run. In failing runs N holds 42 blocks for T; in passing runs it holds 44.

## Rates (the file run alone, loopback, no contention)

| Commit | Runs | Failed |
|---|---|---|
| `ad63fc4f` (2.1.0 + the nine 2.1.1 fixes, before #80) | 5 | 2 |
| `4b283353` (mid #80) | 6 | 1 |
| `34fc2e65` (HEAD) | 3 + 2 debug | 2 + 2 |

So it predates the #80 work. Two `git bisect run`s blamed `8f95a784`, but that commit changes only the shared WebSocket listener, which this scenario never enables. Those results are noise from a flaky test. Logs: `tickets/.logs/release-gate-2026-12-08.{bisect,bisect3,baseline-x5,strand-moves-head-x3}.log`.

This is not the recorded entry for this file in `tickets/.pre-existing-known.md`. That one was two blocks one revision behind under contention, fixed by `always-on-replica-can-stay-a-revision-behind-a-commit-it-missed`. Here M holds nothing.

## What the debug run shows

Run with `DEBUG=sereus:cadre:peer-join-backfill,sereus:cadre:strand-manager,sereus:cadre:strand-addr,sereus:cadre:strand-redial`:

- After the move, N restarts both strands in party A, and M's watcher launches a storage replica of each.
  - S: M's replica started at 04.121 and N's S node at 04.413. N pushed every block to M's replica within a second.
  - T: N's T node started at 04.647 and M's replica at 04.729. No push or catch-up ever targets M's T replica's peer id. Every T catch-up line is between N's T node and P's T node, which already hold all 42.
  - In an earlier failing run the order was replica first, about 50 ms ahead, so the order alone doesn't decide it. What matters is how close together the two starts are.
- M's T replica's redial loop (`strand-peer-redial.ts`) looks every 5 s and logs nothing until shutdown 61 s later. It then logs "no member connected; dialing 1 known member(s)" for N's T node, which is gone by then. So for about 61 s, `knownMembers` was empty: no FRET record, no seed address, and no address-book address for N's T node as a party machine.
- So M's address book had no address for N's T strand node for a minute, although N's T node was running the whole time. The strand-addr asks are what should have supplied it. Per `docs/network/strand-addressing.md` → "Asked again while the strand runs", an empty answer is retried after 1 s, doubling, with a wake armed. Retries at 1, 2, 4, 8, 16 and 32 s add up to about 63 s, which matches the delay. That fits N answering M's asks for T **empty, repeatedly**, while N's T node was up. Not yet confirmed.

## Hypotheses to test, in order

1. **N's `StrandAddrService` answers empty for T while the node is running.** Possible causes: it reads a strand registry or party view that hasn't caught up with the move; it answers from the B-era record; or the answer is gated on a membership check that M doesn't pass yet for T. Log each ask and answer on both sides with `sereus:cadre:node` (or the namespace `refreshStrandPeerAddrs` logs under) and check what N returns.
2. **M asked once at launch, got empty, and the wake does not fire.** Either it isn't armed for a strand launched mid-pass, or it's cleared by `prunePeerStrandKeys` when the sibling's connection churns during N's restart. If this is the cause, the next ask happens only on a cohort change or the two-minute backstop.
3. **N's T node is missing from M's `partyMachines` set,** which comes from the control database, so the redial can't dial it from the address book either.

Whichever it is, the fix must not raise the test's 60 s wait. The coverage step normally closes on its first poll.

## Release

This blocks a clean 2.1.1 gate. The maintainer decides whether to release with it recorded in `tickets/.pre-existing-known.md` instead. It was very likely latent in 2.1.0, since it reproduces at `ad63fc4f`.

## TODO

- Reproduce with the extra logging; get a failing run within about five tries.
- Confirm or refute hypotheses 1–3, fix the cause in cadre-core, and add a unit spec for the mechanism.
- Run the file alone 10 times: 10 must pass.
- Fix `docs/network/strand-addressing.md` if it misdescribes the retry.
