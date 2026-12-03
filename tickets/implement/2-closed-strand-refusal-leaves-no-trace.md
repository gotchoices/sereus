description: When a private shared workspace refuses one of its own machines because it holds no record that the machine belongs, nothing anywhere says so. The only symptom is the message an ordinary network outage gives, so nobody can tell the two apart.
architecture: docs/strands/membership.md#who-the-strands-machines-will-talk-to
files: packages/cadre-core/src/strand-revocation-enforcer.ts (`isAdmitted`, `authorizeStream`, `doRefresh`), packages/cadre-core/src/strand-instance-manager.ts (line ~1206, the `authorizeInboundStream` wiring), packages/cadre-core/src/strand-admission-protocol.ts, docs/strands/membership.md
repro: static
----

Found while investigating [gotchoices/sereus#73](https://github.com/gotchoices/sereus/issues/73) (see `fix/closed-strand-founded-on-1-25-fails-every-commit-after-upgrade`). That report could not be diagnosed from what the machines logged, and this is why.

## What is wrong

A closed strand serves a peer only when it has evidence the peer belongs: a `MemberPeer` binding under a live `Member` row, an admission proof, or the launch window before it has read its own membership rows. The verdict is `StrandRevocationEnforcer.isAdmitted`, and the gate that acts on it is `authorizeStream`, wired as `createLibp2pNode({ authorizeInboundStream })`.

**That gate emits no log line of any kind.** Every `log(...)` call in `strand-revocation-enforcer.ts` is in the snapshot refresh, the proof placement, the teardown sweep, the self-revocation signal and the connection gater; `isAdmitted` and `authorizeStream` contain none. So a refusal is completely silent.

The one line that is emitted after each refresh — `snapshot refreshed: N revoked, M admitted peer(s), K redeemable invite(s)` — carries only counts. It never names a peer id. So even with `sereus:cadre:strand-revocation*` turned on you cannot answer "is this sibling in my admitted set?", which is exactly the question a report like #73 turns on.

The consequence travels all the way to the user. Every refused stream is a cohort member that does not answer, so a commit fails with Optimystic's `Failed to get super-majority: 1/3 approvals (needed 3, 0 rejections)` — byte for byte what a machine that is merely offline produces. `docs/strands/membership.md` already accepts the underlying behaviour ("A legitimate machine with no claim the peer it dialled can see is refused … That turns a replication delay into a connection failure the user sees"). What it does not accept, and what this ticket fixes, is that the failure is indistinguishable from an outage and leaves no trace to diagnose it from.

Note the asymmetry the design relies on: the strand's *own* machines are the ones most likely to be refused wrongly, because a binding that has not replicated and a proof that was not accepted look identical from outside. There is no strangers-only reading of this gate under which silence is safe.

## What to build

The goal is that a machine refusing its own siblings is visible — in the log at debug level, and to an app that is deciding what to tell its user. Three pieces, smallest first:

**Name the peers in the snapshot line.** The refresh already holds both sets. Logging the peer ids (or, on a wide strand, a bounded sample plus the counts) makes "which siblings do I admit?" readable without new instrumentation.

**Log the refusal at the stream gate.** `authorizeStream` is per stream, not per peer per cohort assembly, so one line per refusal is affordable — but a peer that keeps dialling must not flood the log, so de-duplicate per (peer id, verdict) and re-log only when the verdict changes or after a cool-off. Say which of the verdicts refused: in the deny set, or unclaimed on a snapshot this machine has read. Do **not** put this inside `isAdmitted`: the cohort predicate and the block catch-up judge on that method on hot paths (see the NOTE on `strandNetworkMember`).

**Give the app something to read.** The reporter's actual ask is that an app be able to tell its user something truer than "offline". The honest, locally-available signal is: this machine has read its membership rows, and a peer it is refusing is one its own party's control database names as a machine of this strand. That is a real condition, not a guess from timing — `StrandPartyMachines.machines()` already holds the party's machines for the strand, and the enforcer already holds the verdict. Surface it on the path an embedder already watches (an event beside `strand:revoked` / `strand:error`, or a field on the strand's status — pick one and say why in the handoff), and keep it out of the app's own commit error, which never travels through cadre-core.

Keep this ticket to observability. Changing *who gets admitted* is not in scope.

## Tests

One: that a closed strand which refuses a peer reports it. The enforcer unit-tests against an injected `readRows` with no strand database (`StrandRevocationEnforcerDeps`), so the refusal path is reachable cheaply — assert the reported verdict and that a repeated refusal by the same peer does not repeat the report. Do not add a test for the snapshot line's wording.

## TODO

- Read `strand-revocation-enforcer.ts`'s module doc before touching it: the four gates and why only the per-stream one carries the allowlist are argued there, and the refusal log belongs at that gate only.
- Name the admitted and revoked peer ids in the refresh log line, bounded on a wide strand.
- Add the de-duplicated refusal log at `authorizeStream`, carrying the strand id and which verdict refused.
- Decide and implement the app-readable signal for "I am refusing a machine my own party names for this strand"; wire it through `StrandInstanceManager` to `CadreNode` the way `strand:revoked` is wired.
- Add the one enforcer test above.
- Update `docs/strands/membership.md` → "Who the strand's machines will talk to" to say what a refusal reports and what an app can read; if a limit remains (for example that a stranger's refusal is still only a debug line), put it in that document's "Limits and accepted tradeoffs".
- In the handoff, say plainly whether this would have answered #73 from the reporter's logs alone.
