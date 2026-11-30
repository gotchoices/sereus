description: When a machine is removed from a party, one of the party's other machines no longer hangs up on it, since the change that makes invitation-only workspaces serve only members' machines. Blocks the next release.
architecture: docs/strands/membership.md
files: packages/integration-tests/src/scenarios/client-survives-party-key-replacement.integration.ts, packages/cadre-core/src/strand-revocation-enforcer.ts, packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-admission-proof.ts, packages/cadre-core/src/strand-instance-manager.ts
repro: deterministic
----

# A removed machine is not cut by a sibling, after the allowlist

Found in release prep for 1.26.0 (2026-11-30). `client-survives-party-key-replacement` fails at step 4 in the full `yarn check` and again run alone:

```
yarn workspace @serfab/integration-tests exec vitest run src/scenarios/client-survives-party-key-replacement.integration.ts
```

```
Timeout waiting for A2 holds no strand connection to A3: the old key's departure replicated to A2 after 60000ms
 ❯ awaitCut src/harness/strand-machine.ts
 ❯ src/scenarios/client-survives-party-key-replacement.integration.ts:323
```

The step before it passes: A1, which made the removal, cuts A3. A2 reads the client's new binding (step 3) but never hangs up on A3. The scenario passed at the 1.25.0 gate (2026-11-26). Since then the only changes on this path are the four #69 tickets: `strand-admission-snapshot`, `strand-admission-proof-protocol`, `strand-closed-admission-is-an-allowlist`, `strand-stranger-is-refused-scenario`. Their reviews ran other scenarios but not this one.

## Hypotheses to check

- **A3 is not in A2's revoked set.** Teardown sweeps only revoked peers. After the key replacement, A3's binding under the old member key may be dropped from A2's view as "unclaimed" rather than recorded as revoked (an orphaned `MemberPeer` row), so A2 refuses A3's streams but never hangs up the connection. Check what `deriveAdmissionSets` gives A2 for A3 once the old `Member` row is gone.
- **A3 keeps re-opening the connection.** `StrandAdmissionPresenter` offers A3's proof, signed with the old key it still holds, to every peer it meets every `STRAND_ADMISSION_PRESENT_INTERVAL_MS`. A refused proof still costs a connection, so `strandConnectionsTo(A2, A3)` may never reach 0 even when A2 does cut.

Decide which is wrong: the code, or the scenario's claim. If the scenario should now count something else, say why in the scenario and in `docs/strands/membership.md` → "What removal does to the network".

## TODO

- Reproduce alone with `DEBUG=sereus:cadre:strand-revocation,sereus:cadre:strand-admission*`.
- Find which hypothesis (or another) holds; fix it; the scenario passes alone and in the integration shard.
- Run the other removal scenarios too (`strand-removal-cuts-network`, `strand-party-removal-via-formation-e2e`, `machine-removal-*`).
