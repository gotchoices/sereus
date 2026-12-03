description: A private shared workspace created on release 1.25 stops accepting any change once all of its machines are upgraded to 2.0 — each machine trusts only itself — and the app gets the same error an ordinary outage gives, so it cannot tell the user what happened or what to do.
architecture: docs/strands/membership.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-revocation-enforcer.ts (`deriveAdmissionSets`, `isAdmitted`, `readRows`), packages/cadre-core/src/strand-admission-protocol.ts, packages/cadre-core/src/strand-instance-manager.ts (`admissionProvingKeys`), schemas/strand.qsql, docs/strands/membership.md
repro: none
----

**From [gotchoices/sereus#73](https://github.com/gotchoices/sereus/issues/73)** (Sereus Health, on 2.0.0).

## What the reporter sees

A closed strand founded on 1.25.0: a phone founder plus two cadre-cli nodes of the same party, all bound (`Strand.MemberPeer` rows written on 1.25). All three machines are upgraded to 2.0.0 with their stores kept and restarted. From then on every commit on that strand, on every machine, fails:

```
✗ Strand error (145a7672-…): Failed to get super-majority: 1/3 approvals (needed 3, 0 rejections)
```

Each machine approves only itself, for 6+ minutes and across an app restart; the app cannot open its database. A cadre founded fresh on 2.0 with two fresh 2.0 nodes works normally.

The 2.0.0 release notes say "Upgrade every machine of a closed strand … a 2.0.0 machine refuses [a 1.25.0 one] until its binding has replicated there", which reads as if an all-2.0 strand founded on 1.25 keeps working. The reporter expected to need export and restore instead, and asks which is intended.

## What to establish

1. **Reproduce in Node:** found a closed strand on 1.25.0 (published packages) with three machines of one party on file stores, stop them, restart all three on the working tree. Each should report 1/3 approvals.
2. **Name the cause.** Read each machine's enforcer snapshot after restart (`sereus:cadre:strand-revocation*`, `sereus:cadre:strand-admit*`): does it reach `ready`, and are its siblings in the admitted set? Candidates, in order of what to check: the 1.25 `MemberPeer` / `Member` rows do not satisfy 2.0's "binding under a live `Member` row" derivation (a column, signature or key-format difference); the 2.0 strand schema differs from what a 1.25 store holds, so the membership read fails and the enforcer never becomes ready (then `isAdmitted` should admit everyone during the launch window — check why it does not); or the proof exchange fails between siblings for a reason that also matters on fresh 2.0 strands.
3. **Then decide the fix by cause.** Project policy is "no backwards compat yet" (`AGENTS.md`). If the cause is a 1.25-shaped record that 2.0 rightly does not trust, the fix is documentation: the release notes and `docs/strands/membership.md` "Limits and accepted tradeoffs" say an in-place upgrade of a 1.25 closed strand is not supported and the path is export and restore into a strand founded on 2.0. If the cause would also bite a 2.0 strand (for example a restart over a kept store), it is a bug: fix it.

## Asked for either way

The reporter asks for a failure an app can detect: today the strand fails with the same `Failed to get super-majority` an ordinary outage gives, so the app cannot tell its user "this strand comes from an incompatible release". If the cause is a store from an older release, the launch that finds it should say so — a named error or a strand status the app can read. That is in scope for this ticket only if the cause gives the launch something it can actually detect (a schema or record-format difference); a guess from timing is not a detection.

Reporter offers to build the Node repro if in-place upgrade is supposed to work; we can do it ourselves since the 1.25.0 packages are published.
