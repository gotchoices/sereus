# Inviting and joining

How one party invites another into a strand and how the invited party joins: invitations, the formation protocol that redeems them, which machines answer and under what deadlines, and the refusals a joiner can receive. For app developers who build invite and join flows and for maintainers of the formation code.

Related: [retrying a join while the inviter is offline](pending-join.md) · [a joining machine's first sync](first-sync.md) · [strands: model and lifecycle](lifecycle.md) · [closed-strand membership](membership.md) · [closed-strand keys](keys.md) · [how a strand's nodes find each other](../network/strand-addressing.md) · [formation approval hook](../formation-approval-hook.md) · [cadre-core API guide](../api.md)

## Formation invitations

A formation invitation lets a party that holds it join one strand of the inviting party. It has two halves, made by two calls.

- **The envelope** (`OpenInvitation`): a token, the sApp id, an expiration, and a bootstrap list of addresses of the inviting party's machines. The inviter gives it to the other party out of band, as text or a link. `CadreNode.createOpenInvitation(sAppId, expirationMs)` mints it; the default lifetime is 24 hours. `encodeInvitation` and `decodeInvitation` convert it to and from a base64url string. The token is minted from the cryptographic random source and carries 128 bits, and no log line or error message anywhere in the system contains one — a short non-reversible tag of it stands in, so that a credential that admits its holder never reaches a terminal's scrollback or an app's error reporting.
- **The row** (`CadreControl.FormationInvite`): the owner-signed record, in the inviter's control database, that makes the token redeemable. It replicates to every machine of the inviting party, so any of them can check the token.

Minting the envelope writes no row, and a token with no row is refused as `token-unknown`.

### Publishing the row

An app publishes the row in one of two ways, both owner-signed:

- **With the founding.** `foundStrand({ …, formationInvite })` writes the invitation in the same control transaction as the strand it is bound to, so a machine that holds the strand row also holds the invitation.
- **Separately.** `publishFormationInvite(token, sAppId, options)` writes the row alone, for a strand that already exists.

The row's options:

| Option | Effect | When omitted |
| --- | --- | --- |
| `strandId` | Binds the invitation to that strand of the inviting party. | Unbound: each redemption creates a new open strand. |
| `expiresAtMs` | Time after which the token is refused as `token-spent`. | Never expires. |
| `totalUses` | Number of redemptions allowed. | Unlimited. |
| `validationUrl` | An outside approval hook that must sign off each redemption. | No outside approval. |

An invitation to a new closed strand (adapted from `createInvitation` in `packages/reference-app-web/src/lib/cadre-web.ts`):

```ts
const invitation = await cadre.createOpenInvitation(CHAT_SAPP_ID, expirationMs);
const { strandRow, ready } = await cadre.foundStrand({
	strandId: crypto.randomUUID(),
	type: 'c',
	memberPrivateKey: await generateStrandMemberKey(),
	sAppConfig: getChatSAppConfig(),
	formationInvite: { token: invitation.token, expiresAtMs: invitation.expiration.getTime() },
}, { background: true });
const encoded = cadre.encodeInvitation(invitation);
```

`createOpenInvitation` throws when no machine of the party has an address for the bootstrap list. The example mints the invitation before founding so that a node that cannot be reached founds no strand.

### Bound and unbound invitations

- **A bound invitation** names a strand the inviter already founded. A redemption records the joiner's consent against that strand and creates nothing. The joiner receives the strand id and, for a closed strand, its read secret and a single-use membership invitation ([the invite-to-join handshake](membership.md#the-invite-to-join-handshake)).
- **An unbound invitation** names no strand. Each redemption makes the responder mint a strand id and write an open `Strand` row and the consent row in one transaction (`ControlDatabase.redeemInvitation`). The joiner's consent authorizes that row with no owner signature ([Three layers of consent](lifecycle.md#three-layers-of-consent)). The strand appears on the inviter's machines as `strand:discovered`, and its row names no founder, so the inviting app starts it with `addStrand({ …, founder: true })`.

The reference apps publish only bound invitations.

### Outside approval

An invitation with a `validationUrl` is redeemable only when the service at that URL signs an approval with a key the inviting party enrolled through `CadreNode.enrollValidationKey`. The approval covers the token, the joiner's nonce, the strand id, the joiner's key and the disclosure, so it approves exactly one join. Enrollment is replicated state, so a party enrolls the key before it hands out invitations that depend on it. [Formation approval hook](../formation-approval-hook.md) specifies the HTTP contract.

## The formation protocol

Formation is one request and one answer over a libp2p stream between the two parties' control nodes, under the protocol id `/sereus/formation/1.0.0` (`strand-formation-protocol.ts`). The joining side is the **initiator** and the inviting side the **responder**.

```mermaid
sequenceDiagram
    participant A as Inviting party (responder)
    participant B as Joining party (initiator)
    Note over A: Strand founded, FormationInvite<br/>bound to it published
    Note over B: Receives the invitation out of band
    B->>A: contact: token, consent signature, nonce, disclosure
    Note over A: Check consent, token, disclosure.<br/>Approve, issue membership invitation,<br/>record FormationUsage
    A->>B: result: party id, cadre addresses, strand id,<br/>read secret and membership invitation (closed),<br/>live strand-network addresses
    Note over B: Record the join, then start the strand<br/>with addStrand
```

### What the joiner sends

`CadreNode.formStrand(invitation, disclosure)` runs one formation. For each attempt it generates a new key pair and a single-use nonce (`usageStampId`), then signs a consent digest over the token, the nonce, its public key and the canonical text of the disclosure. The contact message carries all of these and the joiner's own addresses.

The **disclosure** (`StrandFormationDisclosure`) is what the joiner tells the inviter about itself: optionally a purpose, an identity bundle and app metadata. cadre-core sets the disclosure's `partyId` field to the peer id of the key generated for this formation, replacing any value the app passed. The responder refuses a disclosure whose canonical JSON exceeds 8 KiB, because that text is stored in a replicated table and signed by the approval hook.

The responder stores the joiner's key and signature in the `FormationUsage` row, so any later reader of the inviter's control database can verify the consent (`verifyFormationConsent`) without trusting the machine that answered.

### What the responder checks, in order

1. **Capacity.** A responder at its limit of 100 concurrent sessions answers `busy`.
2. **Consent.** The signature must verify, and the peer id the joiner claims must be the id of the presented key. This precedes the token check because it needs no database read.
3. **Token.** The invitation row must exist on this machine, be unexpired, and have uses left.
4. **Disclosure.** An embedder-supplied validator may refuse it; without one every disclosure passes.
5. **Provisioning.** For a bound invitation the responder obtains the outside approval if the invitation names one, re-checks that a use remains, issues the joiner's membership invitation into a closed host strand, and only then writes the `FormationUsage` row. For an unbound invitation it obtains the approval and writes the new `Strand` row with the usage row.

In that order, a refused approval writes nothing into the host strand, a membership invitation that cannot be issued is reported before the token is spent, and a closed-strand join is never approved without a membership invitation. Between the consent check and the token check sits one wait rather than a check: a redemption whose records have not all reached this machine is [held](#holding-a-redemption-that-is-only-early) for a few seconds first, which is why the consent check comes before any database read.

### Holding a redemption that is only early

An invitation is handed out and the inviting app is then closed, so the machine that answers is often not the machine the records were written on seconds earlier. A machine missing one of them used to refuse at once, and the joiner's retry landed well after the record arrived. It now holds the redemption instead and answers as soon as it can, on the first request.

Six of the [rejection codes](#formation-rejection-codes) are held, because each names a record that may be seconds away: `token-unknown`, `host-strand-unknown`, `host-party-key-missing`, `host-strand-not-running`, `host-strand-unavailable` where the host strand's database is still being built, and `approval-invalid` where no approval key has reached the machine. The consent and disclosure refusals are answered at once, so are the other approval refusals, and so is `token-spent`: nothing a machine could wait for changes them.

**One allowance per session**, two link round trips — 7 seconds at the default declaration — drawn down across whatever that session is missing. The machine decides what it is missing with the same walk the [readiness probe](#whether-a-named-machine-can-answer-yet) answers with, repeats that walk on every wake, and lets the normal path run once the allowance is out. The refusal the joiner then reads is exactly the one it would have read at once.

**A hold is woken by data landing in the machine's own control store**, not by a table notification: the first row a table receives raises no such notification, which is exactly the case of an invitation's row on a machine that has never answered a redemption. Every record a hold waits for arrives as blocks landing in that store, and the host strand going live is itself driven by the same signal. A machine that stores no control blocks holds nothing.

**At most 32 redemptions are held at once**, under the limit of 100 concurrent sessions. Over that, nothing is held and the answer is immediate: an unknown token cannot be told from a guessed one, so a flood of guesses must not fill the session pool with holds while redemptions that could be answered now still need slots.

**A hold for the invitation's own row ends before the connection can.** [The connection gate](../cadre/control-security.md#the-connection-gate) keeps the formation stranger window open only while this machine holds an invitation it can see, so if that row is not here the joiner is a stranger, and its connection carries the [provisional-admission](../cadre/control-security.md#provisional-admission) deadline. Such a hold therefore also ends one round trip before that deadline: an aborted stream would tell the joiner less than the named refusal it replaced. Every other hold is on a connection admitted outright, since the token check having passed means the row is here.

### What a refusal and an approval disclose

A refusal carries a fixed code and a human-readable reason, and nothing else. Only an approving result reveals the responder's party id, its cadre addresses, a closed strand's read secret, the membership invitation and its live strand-network addresses.

The joiner validates an approval before accepting it. The built-in validator refuses a result that omits the responder's identity or cadre addresses, or that names no strand. An empty list of strand-network addresses passes: the responder's strand may not be running yet, and the list it does hold is narrowed to what this joiner could dial, which can leave nothing ([what crosses a party boundary](../network/strand-addressing.md#what-crosses-a-party-boundary)).

### What the joiner does with an approval

`formStrand` then completes three steps before it returns:

1. It records the responder's strand-network addresses, the only addresses of the other party's strand nodes the joiner is given ([strand-address resolution](../network/strand-addressing.md#strand-address-resolution)).
2. For a closed strand, it creates or reuses this party's membership key and keeps the membership invitation, which the strand's membership loop redeems once the strand is running ([How the runtime completes a join](membership.md#how-the-runtime-completes-a-join)).
3. It remembers the join, so the strand is offered again after a restart ([what a joiner's node remembers](keys.md#what-a-joiners-node-remembers)).

If the second or third step fails, `formStrand` throws `FormationPostApprovalError`. The token is already spent, so the user fixes the local cause, usually the key store or a missing owner signer, and asks for a new invitation.

The app then starts the strand with `addStrand`, passing a strand row built from the result (adapted from `joinViaInvitation` in the same file):

```ts
const invitation = cadre.decodeInvitation(encoded.trim());
const result = await cadre.formStrand(invitation, disclosure);
await cadre.addStrand({
	strandRow: {
		Id: result.strandId,
		MemberPrivateKey: result.memberPrivateKey ?? null,
		Type: result.memberPrivateKey ? 'c' : 'o',
		FounderOwnerKey: null,
		FounderPeerId: null,
	},
	sAppConfig: getChatSAppConfig(),
});
```

`result.memberPrivateKey` is the closed strand's read secret; the result carries no type field, so its presence is how the joiner knows the strand is closed. `result.invitePrivateKey` is the key the joiner generated for this formation. It is neither the read secret nor the party's membership key.

That `addStrand` does not resolve as soon as the strand starts: a joining machine commits nothing until it has received the strand's tables from a member, so the call waits for that first sync ([a joining machine's first sync](first-sync.md)).

### One redemption, one row

The joiner's nonce, `UsageStampId`, is the primary key of `FormationUsage`. Concurrent redemptions of one invitation therefore never compete for a row key, and no approved join is discarded because another committed first. The use limit is enforced by counting committed usage rows, which has a [limit](#limits-and-accepted-tradeoffs) of its own.

## Who answers formation

Every `CadreNode` answers formation for its party from `start()` on, whatever kind of machine it runs on. Every machine of a party holds the replicated `FormationInvite` and `FormationUsage` rows, so an always-on machine can admit a joiner while the phone that minted the invitation is offline.

- **A node with no owner key can answer**, such as a cadre-host node or a provider container. The responder writes only the `FormationUsage` row and, for an unbound invitation, the `Strand` row, and the joiner's consent authorizes both.
- **A machine that is not ready to issue the membership invitation refuses retryably, and says which step it is on.** Issuing a closed strand's membership invitation needs the strand's row, this party's membership key for it and the strand running on the answering machine, which wakes it if it hibernates. A machine missing one of those answers the matching code from [the rejection codes](#formation-rejection-codes), and the joiner tries the next machine.
- **Addresses are read per formation**, because a relay-only node has no address until its relay reservation completes, which is after the responder is installed.
- **Strangers are admitted only while an invitation is outstanding.** [The connection gate](../cadre/control-security.md#the-connection-gate) keeps an exemption open for formation only while the node holds an unexpired invitation with uses left. A token this node minted counts from the moment it is minted, before its row is published.

### Replacing the responder

`CadreNode.initializeStrandSolicitation(options)` replaces the installed responder, for an embedder that needs its own disclosure validator, usage recorder or deadlines. The replacement takes over the tokens the previous responder registered, so the connection gate stays open for invitations already handed out, and without a recorder in `options` it still checks tokens against the control database.

### Formation deadlines

Every formation deadline is derived from the node's declared link round trip, `NetworkConfig.linkRoundTripMs` (`L` in the table, 3.5 s when not declared), because each waits on work that crosses the link between the two parties ([Deadlines and the link budget](../network/deadlines.md)). `formationDeadlines` in `strand-formation-deadlines.ts` holds the derivation.

| Deadline | Role | Value | At the default |
| --- | --- | --- | --- |
| Dial and protocol negotiation | Joiner | `6L + 4 s` | 25 s |
| Wait for the contact message | Responder | `2L` | 7 s |
| Record-arrival hold | Responder | `2L` | 7 s |
| Outside approval hook | Responder | flat | 10 s |
| Provisioning work | Responder | `10 s + 24L` | 94 s |
| Settle grace | Responder | `22L` | 77 s |
| Wait for the result | Joiner | hold + work + grace + `5L` | 195.5 s |
| Whole session | Both | dial + wait | 220.5 s |

**The nesting rule.** Each layer can fail and report before the layer that waits on it gives up: approval hook, provisioning work, work plus grace, the joiner's wait, the session. The joiner's wait and the session each contain one [record-arrival hold](#holding-a-redemption-that-is-only-early) as well, whether or not the session spends it, so a responder that waits out its whole allowance still has its reply read. A caller sets `provisionTimeoutMs` on the responder only and the joiner's wait is derived from it, so no setting can make a joiner time out while the message explaining the failure is in transit.

**Abort leaves the invitation unspent.** When the work budget expires, the responder aborts provisioning. The recorder checks the abort before it writes the `FormationUsage` row, so the joiner, told `provisioning-timeout`, can retry with the same invitation.

**A late write is adopted.** A write that had already passed the abort check cannot be withdrawn, because `FormationUsage` is append-only. A redemption that completes inside the settle grace is therefore reported as an approval, not as a timeout.

## Which machines an invitation names

An invitation's bootstrap list names several machines, so that a joiner can form through an always-on machine while the inviting phone is offline.

### What the inviter puts in the list

`createOpenInvitation` names the minting machine and up to three other machines of the party, with at most four addresses for each other machine (`invitation-bootstrap.ts`). A cadre invitation names the same machines under smaller caps ([The bundle](../cadre/membership.md#the-bundle)).

- **Source.** Another machine's addresses come from its signed `CadrePeer` address record, which must pass the signature, 15-minute freshness and trust checks. A machine whose record fails them is left out.
- **Order.** The machine most likely to answer when the invitation is redeemed comes first ([The order of the machines](#the-order-of-the-machines)).
- **No address of its own.** A phone whose relay is down can still mint an invitation that names an always-on machine of its party.
- **Disclosure.** Whoever holds the invitation learns the peer ids and addresses of the machines it names, before any token check. The party id and the rest of the cadre are disclosed only on approval.

### The order of the machines

The joiner tries the machines in order, and a machine that does not answer costs it one dial deadline ([Deadlines and the link budget](../network/deadlines.md)) before the next is tried. In the main app flow the minting machine is a phone, closed or in the background by the time the invitation is redeemed, while the party often has an always-on machine that could answer at once. An always-on machine runs every strand its party takes part in ([How a strand's data is served](../concepts.md#how-a-strands-data-is-served)), so it can answer the formation in the minting machine's place.

The other machines are sorted by four kinds of evidence, each breaking ties in the one before:

1. **Always on.** The machine's own signed `CadrePeer` record declares it always on. A row that has published no profile counts as not always on.
2. **Reachable now.** First a machine this node holds a connection to that it opened itself, with no relay hop and no relay's limits, because that shows the machine accepts a plain dial. A WebRTC connection does not count, because ICE may have opened a path the joiner's network will not get. Then a machine connected in any other way, then one not connected.
3. **Tenure.** How long this node's FRET service has itself watched the machine stay up. FRET never gossips it, so another machine cannot inflate it. A live connection ranks above tenure because tenure stops growing while a peer is silent.
4. **Newest record.**

Where the minting machine goes depends on its own class (`NodeRoles.alwaysOn`):

- **Always on.** First, with all its addresses (at most four in a cadre invitation), because it is up now and stays up.
- **A device, with an always-on machine named.** Behind every always-on machine and ahead of any other device, with only its best address for a phone, which is its relayed one when it has one. In a cadre invitation that address's slot is kept inside the cap of six.
- **A device, with only devices named.** First, because it is the one machine the person handing out the invitation can keep open, and nothing is known about when the others sleep.
- **A device with no other machine named.** First, with its usual allowance, because it is the only machine that can answer.

### How the joiner uses the list

The joiner groups the list by the peer id each address ends in and runs one formation session per machine, in the order each machine first appears (`dialFormationByMachine`). It drops an address that names no machine.

- **Addresses of one machine share one dial.** The joiner tries every address of that machine under the single dial deadline, so a machine with reservations on two relays is reachable while either relay is up.
- **Next machine.** When a machine cannot be reached, or refuses with a retryable code, the joiner tries the next.
- **Stop.** A refusal that is not retryable ends the formation at once, because every machine of the party would answer the same. An approval that fails the joiner's validation also ends it, because it may already have spent the invitation.
- **All machines failed.** If any machine answered, the joiner throws the last retryable refusal, because "reachable but not ready" tells the caller more than "unreachable". Otherwise it throws one `FormationUnreachableError` that names each machine's failure.
- **One redemption across machines.** Every session sends the same contact message with the same nonce, so at most one machine can record the redemption.

An invitation minted with `foundStrand`'s background form can reach the joiner before the closed host strand is running. The responder then answers `host-strand-not-running`, which leaves the token unspent; `formStrand` throws it and `requestJoin` retries it.

### Whether a named machine can answer yet

An invitation is usually handed out and the inviting app then closed, in the expectation that an always-on machine will let the guest in. `readInvitationReadiness` asks each machine the list names whether it could answer a redemption right now, and `whenInvitationAnswerable` waits until one can. Both are live probes over the party's own control network (`/sereus/formation-ready/1.0.0`, members only), answered by a dry run of the pre-checks a redemption makes: nothing is written, and no strand is woken. The answer is not replicated state — a machine's readiness changes faster than control replication carries it, and whether one particular invitation has reached one particular machine cannot be published at all.

A machine that cannot answer names which of six things it is missing. Each is the step a real redemption would fail on, so they are reported in that order and one at a time:

| Gap | What is missing |
| --- | --- |
| `invitation-record` | The invitation's own row has not replicated to that machine. |
| `strand-record` | A bound invitation's strand row has not replicated there. |
| `approval-key` | The invitation needs an [outside approval](#outside-approval) and no enrolled approval key has replicated there, so that machine would refuse every approval the service offers. |
| `membership-key` | That machine holds no membership key for a members-only strand, so it cannot sign the joiner's membership invitation. |
| `strand-runtime` | The strand is not running there, and is not hibernating either. |
| `strand-database` | The strand is running there with its database still being built. |

A spent or expired invitation is reported as its own answer rather than as a gap, and `whenInvitationAnswerable` ends its wait on one at once rather than at the end of its budget: nothing it could wait for makes such an invitation redeemable, so the remedy is a new invitation. A hibernating strand counts as answerable: a redemption wakes it ([Hibernation](hibernation.md)), and waking one to answer a probe would make a diagnostic cause work.

- **This machine does not count toward the answer.** It is probed locally and reported with the rest, but the summary is over the OTHER machines, because the question is what happens once this one closes. A party whose list names no other machine therefore reports not answerable; the remedy is to stay online, or to add an always-on machine.
- **Unreachable is not the same as not ready.** A machine that gave no answer at all is reported unreachable with no gaps, which means something different to a person deciding whether to close the app. A machine that serves no handler for the probe — an older build, a dedicated relay — reads the same way.
- **Machines may disagree, and are not averaged.** One may hold the invitation's row and not the strand's, another the reverse; the per-machine report is the point.
- **It says nothing about the joiner's network.** Readiness is about this party's own state. Whether the joiner can dial a machine is decided on the joiner's side ([How the joiner uses the list](#how-the-joiner-uses-the-list)).

## Formation rejection codes

Every refusal carries a code from `FormationRejectionCode` (`strand-formation-rejection.ts`). `FORMATION_REJECTION_RETRYABLE` in the same file says which codes are worth retrying.

| Code | Retry | Sent when |
| --- | --- | --- |
| `token-unknown` | yes | This machine has no row for the token; it may not have replicated here yet, so the joiner asks another machine. |
| `token-spent` | no | The invitation expired or every allowed use is recorded. The loser of a redemption race receives the same code. |
| `consent-invalid` | no | The consent signature does not verify, or the claimed peer id does not match the key. |
| `disclosure-invalid` | no | The disclosure validator refused the disclosure. |
| `disclosure-too-large` | no | The disclosure is over 8 KiB. |
| `approval-refused` | no | The approval hook answered no. |
| `approval-unavailable` | yes | The approval hook could not be reached or did not answer in time. |
| `approval-invalid` | no | The approval was malformed, its key is not enrolled, or the hook is misconfigured. |
| `host-strand-unknown` | yes | The host strand's row has not replicated to this machine. |
| `host-strand-not-running` | yes | The host strand is not running here: never launched, still starting, or hibernating and not woken in time. |
| `host-party-key-missing` | yes | This machine holds no membership key for the host strand, so it cannot sign the issuance. |
| `host-strand-invite-refused` | yes | The host strand refused the membership invitation write, which a cohort still settling does. |
| `host-strand-unavailable` | yes | Issuing the membership invitation failed for a reason none of the four above names, including a responder on an older build. |
| `host-strand-must-be-recreated` | no | The host strand's founder is the read-secret key ([keys.md](keys.md#a-strand-whose-founder-is-the-read-secret-key-is-refused)). |
| `busy` | yes | The responder is at its limit of concurrent sessions. |
| `provisioning-timeout` | yes | Provisioning exceeded its work budget. The invitation is unspent. |
| `consent-already-recorded` | yes | This redemption's consent is already recorded here: the same contact was presented twice, or a sibling machine recorded it and its reply was lost. Redeeming the invitation again helps, because that mints a fresh consent; presenting the same contact never does. |
| `conflict` | yes | The consent write failed transiently and its retries ran out. Nothing was recorded. |
| `control-data-unreachable` | yes | This machine cannot read part of the inviting party's control database — nothing here holds the block and its holder cannot be asked, or the copy here is unusable — so the consent write's first read has no answer. Ask another machine. Nothing was recorded. |
| `internal` | yes | An unexpected failure on the responder, its control database being closed mid-session included. |

Six of these are now the answer after a short [hold](#holding-a-redemption-that-is-only-early) rather than at once — `token-unknown`, `host-strand-unknown`, `host-party-key-missing`, `host-strand-not-running`, `host-strand-unavailable` for a database still being built, and `approval-invalid` for an approval key that has not reached the machine — because each names a record that may be arriving. `host-strand-invite-refused` is deliberately not held: it is learnt only by attempting the write, so there is nothing to hold before it, and attempting the write a second time in one session would be a retry rather than a hold. The invitation's own expiry bounds those retries.

A missing code, or one this build does not know, is read as `'unrecognized'` and retried: the two parties may run different versions, and retrying an unknown answer is safe, while giving up on a join that would have succeeded is not.

A refusal the responder can only name by attempting the consent write and reading the failure — `consent-already-recorded`, `conflict`, `control-data-unreachable`, `internal`, and the `host-strand-unknown` or `token-unknown` the control schema's own constraints produce — is also written to the answering machine's own log, naming the invitation by its short tag, the code chosen and the underlying failure. A spent invitation is the one such refusal left out: the write names it outright, and the use counts an operator wants from it go to the diagnostic trace instead. Without that record an operator has no sign that anyone was turned away, since the trace needs `DEBUG=` that a deployed node does not set.

### What the joiner's call throws

After it has tried the invitation's machines in turn, `formStrand` throws one of four errors. `FormationRejectedError` means a responder refused; its `retryable` follows its `code`. `FormationUnreachableError` means no answer was read, and is always retryable. `FormationPostApprovalError` means the responder approved and a step on the joining machine then failed, and is never retryable. A plain `Error` means an approval failed the joiner's validation, which is a misbehaving responder and not a refusal. The [API guide](../api.md) lists the fields of each.

`formStrand` makes one attempt and leaves the party no record of it; `requestJoin` is the call that keeps trying across restarts and across the party's owner machines, described in [retrying a join while the inviter is offline](pending-join.md).

## Limits and accepted tradeoffs

- **The token is the only credential.** A joiner signs its consent with a key it made for the purpose, so whoever presents a token that has a row is admitted unless a disclosure validator or an approval hook refuses, and for a closed strand receives a membership invitation. Send invitations over a trusted channel, and bound them with `totalUses` and an expiry.
- **A use limit can be exceeded by concurrent redemptions on different machines.** Redemptions that arrive together on separate machines, or on machines that have not converged, can each read the same count of usage rows and all commit, exceeding the limit by at most the number of concurrent joiners. A strict per-token sequence number was rejected: under last-write-wins merging the loser's consented join would be dropped with no trace, whereas an extra admission is visible in the usage record and an owner can remove it.
- **A stalled responder is reported slowly.** Each machine that accepts the contact and then stalls costs the joiner up to one session deadline, about three and three-quarter minutes at the default link declaration. One that cannot be dialled costs one dial deadline, 25 seconds. A party on a fast link lowers `linkRoundTripMs` and every deadline shrinks with it.
- **A hold tells a token's holder nothing it could not already read.** Every gap gets the same allowance, so an unknown token held to its bound and refused takes as long as one whose host-strand row never came — except where the connection's horizon ends the invitation-row hold sooner, an age the joiner's own side already knows. A spent invitation is answered at once where an unknown one is held, but `token-spent` and `token-unknown` are already distinct answers on the wire, and holding a spent one would be waiting for something that can never happen. Over the hold cap the answer is immediate, which reports this machine's load rather than anything about the token.
- **A machine that can never run the host strand holds every redemption to its bound.** A node whose strand filter excludes that strand will never hold its membership key nor run it, and a readiness walk cannot tell "not launched yet" from "will never launch here". Each redemption therefore costs the full allowance, 7 seconds at the default declaration, before the refusal it would have had at once. Accepted: the refusal is unchanged and the joiner moves on to the next machine. Revisit if a deployment is seen naming such a machine in its invitations.
- **A readiness walk that consults other machines can outlast the whole allowance.** The allowance covers the walks as well as the waiting, and on a cold responder whose control reads have to ask the cohort one walk can spend all of it. The hold then ends mid-walk and the joiner reads today's refusal, which is the right failure for a machine that is not converged.
- **A commit slower than the settle grace leaves a spent invitation reported as a timeout.** If the consent write outlasts the grace, the joiner is told `provisioning-timeout` and its retry gets `token-spent`. The remedy is to raise the declared link round trip.
- **A refusal tells the joiner which part of the inviting party's state is incomplete.** The `host-strand-*` codes name the step, which a joiner could read as a report on the inviter's machines rather than on its own join. Kept: they are reached only after the consent, the token and the disclosure have all passed, they name no member, no key and no data, and whoever holds the invitation already learns the party's machines and their addresses from its bootstrap list before any check runs. A permanent decision, not pending a condition.
- **A membership invitation can be issued and never delivered.** If the consent write fails or is aborted after the responder issued the membership invitation, the `Strand.Invite` row remains with no holder until its 7-day expiry. Nothing can remove a strand-database row and write the control row atomically.
- **Readiness reports only what is readable on the machine asked.** A redemption also needs the [approval service](#outside-approval) to sign off and two writes to commit: the membership invitation into the host strand's database, and the consent row into the control database. None of the three is readable in advance. The approval covers a nonce the joiner mints for one redemption, so a dry run would spend an approval nobody consented to; and a control write commits across the whole party, so a machine whose cohort is not answering fails it with every local read looking fine. Permanent: a probe that wrote, or that called the service, would cause the work it reports on.

	**Readable is not held.** A control read on the machine asked can be answered by another machine of the party, which leaves nothing held on the machine asked — so an answerable machine is not thereby holding the blocks its own control writes need. A newly claimed machine is kept out of that state by the claim's own wait ([Reconnecting after the restart](../cadre/membership.md#reconnecting-after-the-restart)).
- **A readiness probe does not consult a replaced formation responder.** It answers from the probed machine's own reads, so an embedder that installed its own responder and usage recorder ([Replacing the responder](#replacing-the-responder)) can have a machine answer a redemption the probe calls a gap, or refuse one the probe called answerable. The record-arrival hold reads the same way, so a redemption can be held on a gap that recorder would not report, costing at most one allowance before its own answer. Kept rather than reaching into the replacement, whose recorder need not expose the reads at all; revisit if a deployment ships a replaced responder whose readiness differs in practice.
- **Addresses in an invitation go stale.** The bootstrap list is fixed when the invitation is minted; trying the next machine is the only mitigation.
- **An always-on declaration is not checked.** A machine that declares itself always on but is down still sorts ahead of every device while its record is fresh, up to 15 minutes, so the joiner spends one dial deadline on it. The declaration is self-signed and unchecked, as a seed's preferred peers already accept it; reachability and tenure only order the machines within the always-on group and within the device group. Revisit if redemptions are seen waiting on a down always-on machine.
- **An address that never answers can use up a machine's dial deadline.** All addresses of one machine share one dial deadline, so an address that neither connects nor fails holds the dial until libp2p's per-address timeout or the whole deadline.
- **Formation invitations are sized for text, not QR codes.** An invitation can name up to twelve addresses of other machines; a QR code would need lower limits, as cadre invitations have.
- **One invitee can hold many responder sessions.** A session keeps its slot for its whole provisioning budget. Only a caller with a valid token reaches provisioning, so this matters only if tokens are published to untrusted parties; the fix then is a per-token session limit.
