----
description: When one of a party's machines goes silent (a frozen browser tab, a phone killed in the background), the next change to the party's own settings fails after about 45 seconds. The maintainer needs to decide whether machines that only read can stay out of the group that approves those changes, and what to do for machines that must stay in.
architecture: docs/cadre/control-replication.md#unanimity-at-three-machines
files: packages/cadre-core/src/node-roles.ts, packages/cadre-core/src/cadre-node.ts (`isControlCohortMember`, `createControlNode`), packages/cadre-core/src/control-write-retry.ts, docs/cadre/node.md, docs/cadre/control-replication.md
----

# Decide: a control role for machines that only read, and a silent full member

**Blocked category:** the architecture is silent. `docs/cadre/control-replication.md` says every machine of a party holds the whole control database and is in every control cohort; nothing says whether a machine may opt out. **Unblocks with:** the maintainer choosing below. Requested as [gotchoices/sereus#63](https://github.com/gotchoices/sereus/issues/63) (risavkarna).

## What was measured (sereus#63, 2026-11-29)

Sereus 1.25.0, Optimystic 1.30.0. A three-machine control cohort (officer plus two keyholders, threshold 0.75, so all three must approve), one member frozen with SIGSTOP:

| Case | Time per control write |
|---|---|
| All running | ~100 ms |
| Read-only voter frozen, kept out of the cohort by the reporter's local patch | ~91 ms |
| Full member frozen: **first** write after the freeze | **fails**, 42–49 s, on libp2p's dead-connection detection |
| Full member frozen: later writes | 59–138 ms (the cohort shrank to 2, the pend deferred to the absent member) |

On 1.23 every write took 84–105 s. Optimystic#64's silent-member grace does not apply here: with three members at 0.75, one silent member leaves nothing for the grace to decide. The reporter still runs a local patch (an `isNetworkMember` refusal) to keep browsers and voter phones out of control cohorts, and asks for a supported way.

## Option A — a control client role for machines that only read (recommended)

A fifth entry in the `roles` block, for example `controlCohortMember: false`, mirroring `strandCohortMember: false`: the machine's control node is an Optimystic client (`servesBlocks: false`). It reads and writes the control database through the serving machines and is never in a cohort another machine's write waits on. `isControlCohortMember` refuses it on every other machine, which needs its role to be visible in a replicated row (`CadrePeer` or the machine's enrolment), not only in its own config.

- **Cost:** such a machine cannot read its party's control database while no serving machine is reachable. Right for a dashboard browser or a voter's phone; wrong for a party of phones only, which is why it stays opt-in and the `device` preset keeps `true`.
- **Cost:** "every machine holds the whole control database" stops being an invariant. Docs to change: `docs/cadre/control-replication.md` → "The control network replicates to the whole party", `docs/cadre/node.md` → the roles table.
- **Unsettled detail:** a party must keep at least one serving machine. Refuse a configuration (or a claim) that would leave none.

## Option B — the first write after a full member goes silent

Independent of A: a keyholder that must approve still freezes. Two shapes:

- **B1, retry once the cohort has shrunk.** The shortfall here counts no rejection, which the control-write retry already classes as retryable, but its 10 s budget is spent by the time the 42–49 s attempt fails, so the retry gives up. Allow one more attempt when the failure named a member that the cohort has since dropped. The caller then sees one slow success, not a failure. Recommended.
- **B2, a shorter bound on a silent member's promise.** Fails faster, but still fails, and fights `decide-link-deadlines-from-measured-response-time` (#48), which moves deadlines the other way on slow links. Not recommended.

## Rejected — let a small cadre commit without the unreachable member

`docs/cadre/control-replication.md` → "Unanimity at three machines" shows no threshold lets three machines commit on two approvals without breaking Optimystic's partition-safety condition, and Optimystic does not expose the admission fraction that would change that.

## If nothing is decided

The reporter keeps their patch. Every party with three machines and one frozen member loses one control write per freeze, and a background control write lost that way is reported only as `control:write-abandoned`.

**Reversibility:** A adds a role whose default is today's behaviour, so removing it later affects only machines that opted in. B1 is local to the retry classifier.
