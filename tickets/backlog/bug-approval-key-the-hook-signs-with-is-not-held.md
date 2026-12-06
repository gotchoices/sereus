description: A guest can be turned away for good when the machine letting them in has an approval key, but not the particular one the approval service used to sign them in — a record that was arriving seconds later.
architecture: docs/strands/formation.md#outside-approval
files: packages/cadre-core/src/control-formation-recorder.ts, packages/cadre-core/src/formation-readiness-protocol.ts, packages/cadre-core/src/formation-hold.ts, packages/cadre-core/src/strand-formation-manager.ts, docs/strands/formation.md
repro: static
severity: wrong-result
likelihood: unusual
tradeoffs: It needs a second approver key or a key rotation to happen within seconds of a guest arriving, so a party with one long-standing approver never meets it — and the fix has to move a wait to after a call to an outside service, which is the one place the current design deliberately refuses to wait.
----

# A guest is refused for good when the approval key that signed them in has not arrived yet

## The setting, in plain terms

An invitation can require an outside service to approve each guest. The service signs its approval with a key, and the party must have told its own machines to trust that key. "Told its machines" means a row written on one machine and copied to the others over the network, which takes a moment.

A machine that has not yet received that row cannot accept the approval. Until recently it answered the guest with a permanent "no" — the guest's app stops trying, and the guest never gets in, even though the row arrived a second later. The ticket `formation-readiness-checks-the-approval-key` fixed most of that: a machine with **no** trusted approval key now waits a few seconds for one to arrive instead of refusing.

## What is still broken

The wait is triggered by "this machine trusts no approval key at all". It is not triggered by "this machine trusts a key, just not the one that signed this guest in". So:

- A party that adds a **second** approval service keeps the first service's key. Every machine already trusts a key, so none of them waits. A machine that has not yet received the second key refuses that service's guests permanently.
- A party that **replaces** its approval key is in the same position for as long as the old key is still around, or for as long as the new key has not reached a machine.

In both cases the guest is told "no" forever over a record that was on its way. That is exactly the problem the recent fix was for, reached by a slightly different route.

## Why the obvious fix does not work

The existing wait happens before the machine contacts the approval service, and at that point nothing knows which key the service will use — it has not answered yet. So no amount of checking in advance can tell the difference between "we are ready" and "we are ready for a different key". The machine only learns the key's identity from the approval it gets back.

The root cause is therefore the **position** of the wait, not the check inside it: the machine waits only for the things it can look up before the session starts, so a missing record that is only *named* partway through the session cannot be waited for. The underlying rule the whole hold mechanism serves — a permanent refusal must never name a record that may be arriving — is not yet true for records named late.

## Expected behaviour

When a machine receives a valid approval signed by a key it does not yet trust, it should treat that as "possibly early" rather than "wrong", wait the same few seconds it waits for every other arriving record, and accept the guest if the key's row shows up. Only once that wait is spent should it give the permanent refusal it gives today.

Nothing should re-ask the approval service while waiting: the approval already in hand names the key, and that is the only thing the wait is for. The guest's overall patience, and the machine's one allowance per guest, already bound how long this can take — this must not become a second budget on top of them.

## What to weigh when working it

- The approval call has its own 10-second deadline (`docs/strands/formation.md` → "Formation deadlines"). A wait placed after it has to come out of the same single allowance, so for an approval-requiring guest the two can add up. Decide whether that is acceptable or whether the allowance needs to account for it.
- A party with no intention of ever trusting the offered key — a genuinely wrong or hostile approval — now pays the wait before its refusal. That is the same trade the recent fix already accepted for a machine with no key at all, but it is worth stating again for a case where the approval may really be bogus.
- `approval-invalid` currently covers three different things: a signature that does not verify, a key that is not trusted, and a misconfigured service. Only the middle one is a record that can arrive. Whether that wants its own code, or just its own branch, is part of the work.

## How this was found

Reviewing `ticket(implement): formation-readiness-checks-the-approval-key`, by reading what the new check asks (`ControlDatabase.queryValidationKeys` — "is any key trusted here") against what the redemption asks (`ControlDatabase.queryValidationKeyStampId` — "is *this* key trusted here"). Not reproduced against a running party: `repro: static`. What would confirm it is a two-machine scenario where one machine is given a second approval key, the other is not, and an invitation naming the second service is redeemed against the machine that is behind. A `NOTE:` at `FormationReadinessReads.holdsApprovalKey` in `packages/cadre-core/src/formation-readiness-protocol.ts` cites this slug.
