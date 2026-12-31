/**
 * Dial and reservation budgets derived from ONE declared link round trip, instead of fixed
 * millisecond numbers chosen on a fast local network.
 *
 * Reaching another machine through a relay costs a FIXED NUMBER OF EXCHANGES, not a fixed
 * number of milliseconds. So every budget written as milliseconds has a link speed above which
 * it can never open a connection at all — and the slower the link, the more of them fall over,
 * silently, because an abandoned dial looks the same as a peer that is not there. Counting round
 * trips instead is what stops that class of defect coming back: the next person to widen a
 * budget changes ONE declaration, and the next person to add a dial writes down its round-trip
 * count beside the arithmetic.
 *
 * This module is the only place a new deadline over the link should be written, and in
 * cadre-core's source `yarn lint` enforces it (`LINK_DEADLINE_GUARD` in `eslint.config.mjs`): a
 * value named `…TIMEOUT_MS`, `…BUDGET_MS` or `…DEADLINE_MS` (or `…TimeoutMs` and the like) set
 * to a number rather than a derivation fails, unless the line above it gives one of four
 * reasons. `// eslint-disable-next-line no-restricted-syntax -- link-independent: <why>` keeps a
 * deadline that never waits on the link; `-- link-bound, not yet derived: <ticket slug>` marks
 * one that does and names the ticket that owns converting it. Grep for the second to list the
 * deadlines this module does not yet cover. `-- cuts off by design: <why>; see
 * docs/network/deadlines.md → "Deadlines over Optimystic's reads and commits"` keeps a deadline
 * that does wait on the link, through an Optimystic read or commit, but whose value is what its
 * caller can tolerate: it gives up on purpose and must not grow with the link. That doc section
 * lists every such site. `-- measured, not derived: <where the measurement lives>` keeps a
 * deadline that waits on the link but has no round-trip count to derive from, because it bounds
 * a whole phase of many exchanges whose number depends on the data (a joining machine's first
 * sync): its value is sized from a recorded measurement, which the directive names, and it is
 * re-measured rather than recomputed when a number under it moves.
 *
 * Optimystic's per-peer cohort read deadline is derived here too ({@link cohortReadDeadlineMs}),
 * but declared in another package: `COHORT_READ_DEADLINE_MS` in
 * `quereus-plugin-sereus/src/cluster-size.ts` is the same arithmetic at the default declaration,
 * spelled as a number because that package cannot import this one. `link-budget.spec.ts` pins
 * the two equal.
 *
 * ── The instrument ──
 *
 * Every count and every number below, except the commit count, comes from
 * `packages/integration-tests/src/scenarios/relayed-dial-cost-by-latency.integration.ts`, which
 * is committed and opt-in (`RELAY_DIAL_COST=1`). **Its doc comment is the single home of the
 * measurement**; this module holds only what the derivation needs. Re-run it before changing
 * anything here. The commit count ({@link COMMIT_ROUND_TRIPS}) is a whole-operation
 * measurement from `strand-concurrent-writers-measure.integration.ts` instead; the constant's
 * comment says how it was chosen.
 *
 * ── The unit ──
 *
 * ONE LINK ROUND TRIP is a message from one machine reaching the other and a reply coming
 * back, over the path those two machines actually use — through the relay, when that is the
 * only way they can reach each other. In the instrument, which injects a constant ONE-WAY
 * frame delay `d`, one link round trip is `2d`.
 *
 * A leg between a node and the RELAY is half a link round trip, because it crosses one of the
 * two hops rather than both. That is why the reservation drive's cost reads as "four
 * node-to-relay round trips" in one telling and "two link round trips" in another: same
 * quantity, different unit. This module uses the LINK round trip throughout, so there is one
 * unit to reason in.
 *
 * ── The counts, and what they cost ──
 *
 * | operation                                                        | link round trips | at the declared default |
 * | ---------------------------------------------------------------- | ---------------- | ----------------------- |
 * | open a relayed connection over a relay connection already open    | 4                | 14 000 ms               |
 * | dial the relay itself                                             | 1                | 3 500 ms                |
 * | open a relayed connection, opening the relay connection first     | 5                | 17 500 ms               |
 * | request a reservation on an open relay connection                 | 1                | 3 500 ms                |
 * | negotiate a protocol over an established circuit                  | 1                | 3 500 ms                |
 * | one request and its answer over an open circuit                   | 2                | 7 000 ms                |
 * | open a relayed connection, then negotiate one protocol            | 6                | 21 000 ms               |
 * | open a relayed connection, then one request on it                 | 7                | 24 500 ms               |
 * | one Optimystic commit over connections already open               | 20               | 70 000 ms               |
 *
 * Every row that opens a relayed connection counts opening the relay connection too
 * ({@link RELAYED_DIAL_ROUND_TRIPS}), because a dialer cannot know beforehand whether it holds
 * one, and a budget that is too short fails as silently as an absent peer. The
 * reservation-request row is {@link RELAY_RESERVE_REQUEST_ROUND_TRIPS}. The commit row is an
 * allowance over a measured whole write, not a count of exchanges; its doc comment
 * ({@link COMMIT_ROUND_TRIPS}) says what it covers and when to re-measure it.
 *
 * **Measured** 2026-09-26, one Windows machine, loopback dedicated relay: a relayed dial over a
 * relay connection the dialer already held took 20-25 ms at no delay, **7 255-7 279 ms at 900 ms
 * one-way**, and **12 066-12 094 ms at 1 500 ms one-way**. Four link round trips of pure delay
 * would be 7 200 and 12 000, so the real cost sits about 60-95 ms ABOVE the arithmetic — the
 * handshakes, which no delay figure contains. On 2026-10-01 (libp2p 3.3.11), a dialer holding no
 * relay connection took **15 113 ms at 1 500 ms one-way**: ten one-way delays, five link round
 * trips, 113 ms above the arithmetic. That residue is why {@link DECLARED_LINK_ROUND_TRIP_MS}
 * carries headroom over the link sereus supports rather than matching it exactly: a declaration
 * equal to the supported round trip would derive a budget marginally BELOW the dial it has to
 * contain.
 *
 * NOTE: the instrument splits the delay evenly across both hops (each node's own dialed socket
 * gets the same one-way figure). On a link whose whole round trip sits on one machine's hop to
 * the relay (a phone on a congested mobile link), the exchanges that cross only that hop — the
 * relay dial, the hop-stream negotiation and CONNECT — may cost up to twice their share of the
 * count. Not measured. If relayed dials are seen failing near their budget on such a link,
 * measure that split before raising any count or the declaration.
 *
 * ── Admission decisions ──
 *
 * The table is link time only. Every budget that OPENS a connection also adds
 * {@link ADMISSION_DECISION_TIMEOUT_MS} (2 000 ms) once for each gate the open may pass, because
 * each gate runs on the dialer's clock (the constant's doc says why). A relayed dial passes
 * {@link DIAL_ADMISSION_DECISIONS}, two: a party-run relay's, on the dialer's connection to it,
 * then the called machine's. So a relayed dial is budgeted at 17 500 + 2 x 2 000 = 21 500 ms at
 * the default declaration, a dial plus one request at 28 500 ms, and a reservation drive, which
 * a party-run relay decides twice, at 18 000 ms. The allowance is flat: it is local decision
 * time, not link time, so it does not scale with the declaration. One allowance per gate, rather
 * than slack in the count, is what keeps each budget valid at every declaration.
 *
 * The measurement above crossed no gate. The instrument is bare libp2p on every side, with no
 * cadre connection gater, so the 15 113 ms contains no admission decision at all. The
 * allowances are therefore on top of the measured dial rather than already inside it.
 *
 * ── Optimystic's deadlines, from the same declaration ──
 *
 * cadre states its declared link to Optimystic on the control node and every strand node
 * (`@optimystic/db-p2p`'s `NodeOptions.linkRoundTripMs`), and Optimystic derives its network
 * deadlines from it (`resolveLinkDeadlines` in its `rpc-deadline.ts`), each never below the LAN
 * value it replaced. Optimystic's derivation is link time only, so cadre states the three limits
 * that cover opening a connection itself ({@link optimysticDialLimits}): Optimystic's value plus
 * {@link DIAL_ADMISSION_DECISIONS} admission decisions. At the default declaration:
 *
 * | deadline                                                | link round trips       | at the default | undeclared |
 * | ------------------------------------------------------- | ---------------------- | -------------- | ---------- |
 * | libp2p `addressDialTimeout`, one address of a dial      | 10, + 2 decisions      | 39 000 ms      | 6 000 ms   |
 * | libp2p `dialTimeout`, a dial that carries no signal     | 10, + 2 decisions      | 39 000 ms      | 10 000 ms  |
 * | libp2p `inboundUpgradeTimeout`, the listener's side     | 5                      | 17 500 ms      | 10 000 ms  |
 * | one request's dial, stream negotiation included         | 11, + 2 decisions      | 42 500 ms      | 3 000 ms   |
 * | one request's response                                  | 3                      | 10 500 ms      | 10 000 ms  |
 * | a rebalance transfer's dial, and again its reply        | request dial, ≥ 30 000 | 42 500 ms      | 30 000 ms  |
 *
 * Ten round trips is Optimystic's count for opening a relayed connection through a relay the
 * dialer is not yet connected to, which opens that connection first (about 8.6 round trips over
 * WebSocket, 9.6 over `wss`), with a margin. The two decisions are the gates that open runs
 * through on the dialer's clock: a party-run relay's, on the dialer's connection to it, then the
 * called machine's. Each may take {@link ADMISSION_DECISION_TIMEOUT_MS}.
 *
 * Its churn and under-replication pushes take the request rows' values, and the Quereus plugin
 * derives a write's budgets from the request dial: four of them for the transaction (170 000 ms)
 * and one for cancelling it (42 500 ms). The undeclared column
 * is why cadre always states the value, default included. A fixed 3 000 ms request dial cannot
 * open a relayed connection above 375 ms one-way, and it also bounded the protocol negotiation
 * on a connection that was already open, which is one link round trip: at the supported link
 * every cohort consult was cut off at 3.0 s, before
 * {@link cohortReadDeadlineMs} was reached (measured 2026-09-29, on 1.7.0). From 1.8.0 a cohort
 * consult runs under the per-peer read deadline alone. Optimystic would derive that deadline
 * from the declaration too, at three round trips; cadre states its own, at two
 * ({@link cohortReadDeadlineMs} says why).
 *
 * NOTE: the longer deadlines are paid against a machine that is gone. An Optimystic request
 * to a peer that never completes a connection waits up to the 42 500 ms dial deadline, each of
 * that peer's addresses up to 39 000 ms inside it, and one that connects and never answers
 * waits 10 500. A control write against a connected, silent member fails after about 84 s
 * (one pend round and three cancel rounds; `docs/network/deadlines.md` → "Deadlines over
 * Optimystic's reads and commits"). The dial case was not measured. cadre's cut-off budgets
 * (`CONTROL_WRITE_RETRY_BUDGET_MS`, `CONTROL_READ_RETRY_BUDGET_MS`) are checked between
 * attempts, so one attempt can outlast them by that much. If writes on a fast link are seen
 * waiting out the dial deadline against an unreachable machine, declare that deployment's real
 * round trip instead of the default.
 *
 * The LISTENER's `inboundUpgradeTimeout` is how long the machine being called lets a half-built
 * connection finish its handshakes, and it is the limit that makes a dial outlasting it silent:
 * at libp2p's 10 000 ms and 1 500 ms one-way, the dialer's own 12 094 ms dial RESOLVED while
 * the listener had already thrown the connection away at 10 s, so the first stream over it died
 * with `Unexpected EOF - stream closed while reading 0/1 bytes` and the listener reported no
 * peer at all. cadre leaves it to Optimystic, with no decisions added: its timer starts when the
 * relay hands the listener the inbound circuit, so it runs over the listener's own upgrade and
 * the listener's own decision, never over the dialer's connection to the relay or the relay's
 * decision. So it has to contain the part of {@link relayedDialBudgetMs} its clock covers, not
 * the whole budget: at most the circuit leg ({@link CIRCUIT_DIAL_ROUND_TRIPS}) plus one
 * {@link ADMISSION_DECISION_TIMEOUT_MS}. Optimystic's derivation does at every declaration: five
 * round trips are at least four plus the allowance once the round trip reaches 2 000 ms, and the
 * 10 000 ms floor covers every shorter one. `link-budget.spec.ts` pins that against Optimystic's
 * own derivation, so a change on either side that breaks it fails there rather than silently on
 * a slow link.
 *
 * NOTE: the whole {@link relayedDialBudgetMs} is longer than the listener's limit (21 500 ms
 * against 17 500 ms at the default), so on a link SLOWER than the one declared, a dial over a
 * relay connection the dialer already holds can outlast the listener while its own budget still
 * runs (at the default, between about a 4.4 s and a 5.4 s round trip), and fails silently
 * instead of with a timeout. At or below the declared link it cannot. If streams dying with
 * `Unexpected EOF` are seen on such a link, declare that link's real round trip.
 *
 * NOTE: derived from the declaration alone, so a per-field override that raises a cadre dial
 * budget above it (`controlCohort.perAddressDialTimeoutMs`, `strandBackfill.dialTimeoutMs`)
 * does not raise the listener's limit; a dial that outlasts it gets the silent failure again.
 * If such overrides start being used for slow links, raise the declaration instead.
 *
 * ── What still fails at the supported link ──
 *
 * - **A machine that declares a faster link than its peers.** Every machine is the listener
 *   for the others, so its `inboundUpgradeTimeout` — which Optimystic derives from ITS
 *   declaration — bounds connections other machines open to it. A peer declaring 3 500 ms
 *   dialing a machine that declared 500 ms gets exactly the silent failure above, once its
 *   dial outlasts that machine's 10 000 ms floor. Strand formation has the same
 *   shape: the joiner derives how long it waits for the host's reply from ITS declaration and
 *   the host derives its provisioning budget from its own, so a joiner declaring a faster
 *   link than the host gives up on a reply the host is still entitled to send. Declare the
 *   same link on every machine of a party.
 *   Provisional admission too: a member derives how long it keeps a connection from a peer it
 *   cannot place from ITS declaration ({@link relayedRequestBudgetMs}), so a member declaring a
 *   faster link than a redeeming device can close that device's connection while the device is
 *   still waiting on its redemption.
 */

import { resolveLinkDeadlines, type Libp2pConnectionLimits, type RpcDeadlineDefaults } from '@optimystic/db-p2p';

/**
 * The link round trip cadre assumes when a host declares none, in milliseconds. A deployment
 * that knows its own link states it with `NetworkConfig.linkRoundTripMs` instead.
 *
 * **Why 3 500.** Sereus supports two machines that reach each other only through a relay up to
 * a **3-second link round trip** (1 500 ms each way — a congested mobile or satellite link;
 * `docs/network/deadlines.md` → "The declared link"). The worst relayed dial measured at that link,
 * opening the relay connection first, was 15 113 ms, above the 15 000 ms a declaration of
 * exactly 3 000 would derive, so the declaration rounds the supported link up to the next half
 * second. 3 500 derives 17 500 ms of link time and leaves about 2.4 s over that dial: room for a
 * phone's Noise handshakes, which the loopback measurement on a desktop does not contain. The
 * admission decisions are not in that 2.4 s; they have their own allowance on top (the module
 * doc's "Admission decisions").
 *
 * One budget outside this module does NOT move with it: `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS`
 * (`strand-first-sync-gate.ts`) bounds a whole first sync, which has no round-trip count, so it
 * is sized from a measurement instead and re-measured when this declaration or the cohort read
 * deadline moves. The per-peer cohort read deadline itself does move with it
 * ({@link cohortReadDeadlineMs}).
 *
 * What 3 500 costs, against 2 000: a peer that is genuinely gone holds each operation longer
 * before it is abandoned and retried — the link part of a relayed dial 17.5 s instead of 10 s,
 * of a reservation drive 14 s instead of 8 s, and of a control-cohort dial of one peer across
 * all its addresses 70 s instead of 40 s. The admission allowances add to each (see
 * {@link relayedDialBudgetMs}).
 * Raise it further for a link slower still; lower it only on a deployment where EVERY machine
 * of the party is that close, for the reason the "What still fails" list gives.
 */
export const DECLARED_LINK_ROUND_TRIP_MS = 3500;

/**
 * Link round trips opening a relayed connection costs over a relay connection the dialer
 * ALREADY holds: the circuit open through the relay (hop-stream negotiation and CONNECT, then
 * the relay's stop stream to the called machine), then the encryption and multiplexer
 * handshakes end to end through it. Measured at 8 one-way delays.
 */
export const CIRCUIT_DIAL_ROUND_TRIPS = 4;

/**
 * Link round trips the dialer spends opening its own connection to the relay: transport,
 * encryption and multiplexer handshakes on its one hop. Measured at 2 one-way delays. libp2p's
 * circuit transport opens it inside the relayed dial, under the caller's signal, whenever no
 * relay connection is open yet.
 */
export const RELAY_DIAL_ROUND_TRIPS = 1;

/**
 * Link round trips a relayed dial is budgeted for: opening the relay connection
 * ({@link RELAY_DIAL_ROUND_TRIPS}) and then the circuit over it ({@link CIRCUIT_DIAL_ROUND_TRIPS}).
 * Measured at 10 one-way delays from a dialer holding no relay connection. Counted for every
 * relayed dial, because a dialer cannot know beforehand whether that connection is open.
 */
export const RELAYED_DIAL_ROUND_TRIPS = RELAY_DIAL_ROUND_TRIPS + CIRCUIT_DIAL_ROUND_TRIPS;

/**
 * Link round trips from the moment a relay accepts a client's connection to the moment that
 * client's RESERVE request reaches it. libp2p's reservation store (`@libp2p/circuit-relay-v2`'s
 * `addRelay`) opens the hop stream the instant its dial resolves, without waiting for identify,
 * so:
 *
 * 1. The client's last Noise handshake message and its hop-stream open arrive at the relay
 *    together. A party-run relay's gate runs on the handshake message, then the relay answers
 *    the protocol negotiation.
 * 2. The answer reaches the client and the client's RESERVE request reaches the relay: one round
 *    trip on the client-to-relay hop, which is the whole link round trip when all of the link's
 *    delay is on the client's own hop (a phone on a congested mobile link).
 *
 * The relay's decision on that request is local time, not link time.
 */
export const RELAY_RESERVE_REQUEST_ROUND_TRIPS = 1;

/**
 * Link round trips one whole reservation drive is budgeted for
 * (`relay-reservation.ts`'s `driveRelayReservation`, whose ONE deadline covers the dial, the
 * reservation request and the wait together).
 *
 * The protocol work measured is 2 — dial the relay ({@link RELAY_DIAL_ROUND_TRIPS}) plus request
 * the reservation ({@link RELAY_RESERVE_REQUEST_ROUND_TRIPS}). It is budgeted at twice that,
 * because on a node that keeps libp2p's own relay discovery (a browser tab driving a bare
 * `/p2p-circuit` through `reserveRelays`) the wait afterwards may instead be satisfied by
 * discovery, which repeats both legs after identify has run; 4 is therefore the largest thing
 * this one deadline can be asked to contain, and the poll interval
 * (`DEFAULT_RELAY_RESERVE_POLL_MS`) rounds up on top of it.
 *
 * NOTE: on a node with configured relays discovery is off (`node-transports.ts`), so there the
 * doubling is only headroom, and it is what an unreachable configured relay costs every launch
 * (the whole deadline is polled out). If that launch cost ever matters, budget those nodes at 2.
 */
export const RELAY_RESERVATION_ROUND_TRIPS = 2 * (RELAY_DIAL_ROUND_TRIPS + RELAY_RESERVE_REQUEST_ROUND_TRIPS);

/**
 * Link round trips negotiating one protocol over an ALREADY-OPEN connection costs: the
 * multistream-select exchange that `dialProtocol` / `newStream` runs before the stream is
 * handed back. Measured at 2 one-way delays.
 */
export const PROTOCOL_NEGOTIATION_ROUND_TRIPS = 1;

/**
 * Link round trips one request-and-answer over an ALREADY-OPEN circuit costs: the protocol
 * negotiation ({@link PROTOCOL_NEGOTIATION_ROUND_TRIPS}) plus the request and its response (1).
 * It does not include a dial — a caller that may have to open the connection budgets
 * {@link RELAYED_DIAL_ROUND_TRIPS} separately, which is exactly what the two-field shape of
 * Optimystic's `dialTimeoutMs` / `responseTimeoutMs` pair is for.
 */
export const CIRCUIT_REQUEST_ROUND_TRIPS = PROTOCOL_NEGOTIATION_ROUND_TRIPS + 1;

/**
 * Link round trips one Optimystic commit is budgeted for, over connections that are ALREADY
 * open. **Measured, not counted**: a commit is many sequential exchanges whose exact number
 * the transactor decides, so this is a whole-operation figure and it depends on the Optimystic
 * version.
 *
 * Measured 2026-12-25 on Optimystic 1.36.0, over a 300 ms link round trip, with
 * `packages/integration-tests/src/scenarios/strand-concurrent-writers-measure.integration.ts`.
 * **Its header is the home of the figures**, of the machine's load and of how few runs were quiet.
 * The ones this constant rests on, in link round trips per saved strand insert:
 *
 * | insert | two parties | four parties |
 * | ------ | ----------- | ------------ |
 * | uncontended, slowest of the quiet runs | 3.9 | 8.0 |
 * | refused once and saved at the second try, every run | 8.8-11.4 | 16.8-23.9 |
 *
 * **Why 20, when an uncontended insert takes 8.** A default strand's agreement group has four
 * machines, and the commits budgeted here can meet another machine's write and lose to it once.
 * 28 four-party inserts were saved at the second try. A budget of 20 contains 20 of them. The
 * settle grace built on it (`provisionGraceMs` in `strand-formation-deadlines.ts`) is 22, but the
 * seat read before the write comes out of it: it contains 27 when that read stays on this machine,
 * and 20 when the read takes its full 2. The grace is the one that matters: if it is too short for
 * the commit that spends an invitation, the joiner is told that formation timed out over an
 * invitation that was in fact used. At 12, which is enough for the uncontended insert and for two
 * parties, neither would contain any of the 28. Raising it to 24 would cover all of them, and make a
 * joiner whose responder hangs wait 28 s longer at the default declaration.
 *
 * Three things are outside the budget:
 *
 * - **Heavier contention.** Four parties saving back to back refuse each other repeatedly: the
 *   slowest saved insert took 136 round trips in the quiet run and 164 in any run, and 1 of 64
 *   used up its tries and failed.
 * - **Storage.** The measurement uses memory storage; a commit on a phone also waits for the disk.
 * - **Groups larger than four.** A control group has up to sixteen machines, and no such commit was
 *   measured over a real network. Optimystic's own bench (`concurrent-insert-cost.bench.mjs`)
 *   counts 6 rounds in a group of eight, the same as in a group of four.
 *
 * It measures a strand insert; a control-database insert runs the same network transactor
 * against the responder's own party's machines, which the module doc already says must
 * declare the same link. Re-measure with that scenario, rather than recompute, whenever
 * `@optimystic/*` is bumped. Do not use the `delayed` times of `relay-round-trip-measure` for it:
 * its round trip is 600 ms, not the stated 300
 * (`bug-relay-measurement-joiner-crosses-the-delayed-link`).
 */
export const COMMIT_ROUND_TRIPS = 20;

/**
 * Link round trips one request-and-answer costs when the connection may first have to be OPENED,
 * possibly through a relay: {@link RELAYED_DIAL_ROUND_TRIPS} + {@link CIRCUIT_REQUEST_ROUND_TRIPS}.
 * The shape of cadre's own one-frame control protocols (strand wake, strand address, seed
 * delivery), each of which bounds the dial and the exchange with ONE deadline. Link time only:
 * {@link relayedRequestBudgetMs} adds the dial's admission allowances on top.
 */
export const RELAYED_REQUEST_ROUND_TRIPS = RELAYED_DIAL_ROUND_TRIPS + CIRCUIT_REQUEST_ROUND_TRIPS;

/**
 * Link round trips the SIGNALLING half of a WebRTC upgrade dial costs, over the relay that
 * carries it ({@link webrtcUpgradeDialBudgetMs}): {@link RELAYED_DIAL_ROUND_TRIPS} to open the
 * connection the signalling runs on, then two request-and-answer exchanges over it
 * ({@link CIRCUIT_REQUEST_ROUND_TRIPS} each) — the offer and its answer, then the ICE candidates
 * each side trickles to the other.
 *
 * Counted from `@libp2p/webrtc`'s `initiateConnection`, which opens ONE signalling stream and
 * writes those messages on it. The dial leg is normally not spent at all: an upgrade is
 * attempted only for a peer already reachable over a relay, and that function reuses an open
 * connection to the peer rather than dialing. It is counted because an upgrade attempt races
 * the connection it was triggered by, which can close first.
 *
 * The ICE connectivity checks that follow cross the two networks' own candidate addresses
 * rather than the relay, so they are not link time counted here; they get a flat allowance
 * ({@link ICE_NEGOTIATION_ALLOWANCE_MS}).
 */
export const WEBRTC_SIGNALING_ROUND_TRIPS = RELAYED_DIAL_ROUND_TRIPS + 2 * CIRCUIT_REQUEST_ROUND_TRIPS;

/**
 * What one push of a block-transfer chunk gets BEYOND the latency
 * {@link CIRCUIT_REQUEST_ROUND_TRIPS} covers, regardless of how many bytes it carries, in
 * milliseconds — opening the stream, the receiver persisting the chunk's blocks, the reply, and
 * above all the wait for a share of a link that other work is using at the same time.
 *
 * This is the dominant half of a push's cost, and that is measured, not assumed
 * (`joiner-first-commit-over-slow-relay`'s frame-capped arm: a 20 ms per-socket outbound frame
 * cap in `serial` mode, so 50 frames per second per socket, with the event loop 70% busy
 * process-wide; one Windows machine, 2026-12-01). `peer-join-backfill.ts` logs every push with
 * its bytes and its elapsed time; one 69-block strand store, pushed twice, at two chunk sizes:
 *
 * | chunk cap | bytes in the chunk | elapsed   |
 * | --------- | ------------------ | --------- |
 * | 8 blocks  | 95 201             | 9 842 ms  |
 * | 8 blocks  | 2 367              | 7 140 ms  |
 * | 8 blocks  | 3 879 (5 blocks)   | 10 047 ms |
 * | 16 blocks | 98 304             | 10 027 ms |
 * | 16 blocks | 4 892              | 8 251 ms  |
 * | 16 blocks | 3 879 (5 blocks)   | 18 651 ms |
 *
 * Two things follow. A chunk's BYTES are not what it spends its time on at this scale — 95 KB
 * cost 9 842 ms and 2 367 bytes cost 7 140 ms in the same run — and neither is its block count,
 * since the 5-block chunks are the two slowest rows in the table. What a push spends is stream
 * work on a socket capped at 50 frames per second, and how long that takes depends on what
 * ELSE is on the link: the two 5-block rows are the pushes that ran while the joining machine
 * was also hydrating its tables and running its first-sync probe over the same relayed circuit.
 * That contention is now the normal case, because the catch-up is driven by the admission grant
 * and therefore runs during the join rather than minutes after it
 * (`complete/catch-up-push-never-runs-during-a-closed-strand-join`).
 *
 * 30 000 ms is the 18 651 ms worst case with headroom for a machine busier than the one
 * measured, which makes a small chunk's whole deadline about twice that worst case. The
 * headroom matters more than tightness here: a deadline that is too short loses the WHOLE store
 * (`peerUnreachable()` abandons a run whose first chunk failed with nothing delivered), while
 * one that is too long costs a genuinely dead peer exactly one chunk's wait before its run is
 * abandoned and its retry backoff takes over.
 *
 * This is also what the flat 6 000 ms allowance this replaced had wrong. It was never a
 * measurement — it was the residue of an earlier undivided 10 000 ms deadline — and the 13 000 ms
 * it derived did not expire because the whole store could not cross a relayed link — pushed as
 * one chunk the 69 blocks encode to 124 939 bytes, inside yamux's initial 256 KiB stream window.
 * It expired because one push costs more than 13 s of contended stream work whatever it carries.
 */
export const PUSH_TRANSFER_FLOOR_MS = 30_000;

/**
 * What each KiB of a block-transfer push message gets ON TOP of
 * {@link PUSH_TRANSFER_FLOOR_MS}, in milliseconds. Bandwidth, not latency, so it does not scale
 * with the declared round trip; it scales with the chunk, which is why the allowance is a
 * function of the chunk rather than one number for every push.
 *
 * From the same two runs: the 95-98 KB chunks cost about 1 800 ms more than the small chunks
 * that ran uncontended beside them, which is 18-20 ms per KiB. That is at the edge of those
 * chunks' own run-to-run spread, so treat it as an order of magnitude and not a figure. 40 ms is
 * it with the same headroom as the floor, and it is what keeps the budget honest at chunk sizes
 * the measurement never reached: a full 1 MiB chunk gets 7 000 + 30 000 + 41 000 ms rather than
 * the 13 000 ms every chunk used to get.
 *
 * NOTE: nobody has measured a chunk anywhere near `maxChunkBytes` (1 MiB). The store measured
 * above is 69 blocks of about 1.8 KB, and `maxChunkBlocks` binds long before the byte budget
 * does. A push that times out carrying far more bytes than the rows above is this constant's
 * business; one that times out carrying few is the floor's.
 */
export const PUSH_TRANSFER_MS_PER_KIB = 40;

/**
 * Transfer allowance for one block-transfer push of `chunkBytes` encoded bytes, in
 * milliseconds: {@link PUSH_TRANSFER_FLOOR_MS} plus {@link PUSH_TRANSFER_MS_PER_KIB} per KiB,
 * rounded up to the KiB. Pass to {@link circuitRequestBudgetMs} for the whole deadline.
 */
export function pushTransferAllowanceMs(chunkBytes: number): number {
	return PUSH_TRANSFER_FLOOR_MS + Math.ceil(chunkBytes / 1024) * PUSH_TRANSFER_MS_PER_KIB;
}

/**
 * What ICE — WebRTC's connectivity check — gets on top of the signalling exchanges
 * {@link WEBRTC_SIGNALING_ROUND_TRIPS} covers, in milliseconds: gathering each side's candidates
 * (which includes asking a STUN server for the address it is seen at outside its NAT —
 * `ops/docs/ice-servers.md`) and then the checks between candidate pairs. Those checks cross the
 * two networks' own paths, not the relay, so this part does not scale with the declared relay
 * round trip, any more than a push's bytes do.
 *
 * 25 000 ms is deliberately LONGER than the roughly 23 s the WebRTC stack takes to give up by
 * itself when no candidate pair works (gotchoices/sereus#61), so the upgrade dial's deadline is
 * a backstop rather than the thing that normally ends an attempt. That is the right way round
 * here because nothing waits on an upgrade dial — it runs in the background while the relayed
 * connection carries everything (`docs/network/relay.md` → "Direct connections over WebRTC") —
 * so cutting a slow but working negotiation off would lose a direct path for nothing, while
 * erring long costs one timer.
 */
export const ICE_NEGOTIATION_ALLOWANCE_MS = 25_000;

/**
 * Deadline for one admission decision, after which the fail-open outcome is
 * used (connection admitted / reservation admitted). Both inbound gaters use
 * it: the control node's membership gate (`membership-connection-gater.ts`),
 * and the closed-strand revoked-peer gate (`strand-revocation-enforcer.ts`).
 * It lives here, not beside the gaters, because the dial budgets below add it
 * and this module imports nothing of cadre-core's own: importing the gater
 * would close the cycle link-budget → membership-connection-gater →
 * seed-bootstrap → link-budget.
 *
 * libp2p awaits `denyInboundEncryptedConnection` inside the inbound upgrade
 * WITHOUT racing its inbound-upgrade timeout signal (unlike the pre-encryption
 * `denyInboundConnection` hook), so a decision that never settles wedges that
 * upgrade forever — the connection-manager's inbound-upgrade slot is taken by
 * `acceptIncomingConnection` and released in the `finally` that never runs. The
 * real policy reads the control DB (`listAuthorizedMembers`), which can pull
 * over the network, so "never settles" is reachable. Bounding it keeps the
 * fail-open contract honest: a slow decision admits rather than silently
 * failing closed (or not at all).
 *
 * The control gate's decision waits on the link, through two live control reads
 * (`Revocation`, then `CadrePeer`) that can consult the cohort, yet this deadline
 * cuts it off on purpose and must not grow with the link:
 *
 * - **Fail-open is the designed outcome.** An expired decision admits a
 *   connection and nothing more: the per-protocol stream gates still refuse
 *   every members-only protocol from the materialized snapshot, and unplaced
 *   relay reservations stay capped (`MAX_UNAUTHORIZED_RELAY_RESERVATIONS`).
 * - **The slow case is bring-up, not steady state.** A membership read consults
 *   the cohort only for a block this node does not hold: before a joining
 *   machine has read it from the cohort, or for a table nobody has written on a
 *   party founded before genesis created every control collection. Otherwise
 *   every block the decision reads is held
 *   (`control-founding-consult-budget.spec.ts` pins that). So the gate always
 *   fails open only on a node whose membership reads still consult: one consult
 *   costs about two link round trips, and asking a silent peer costs the
 *   per-peer read deadline ({@link cohortReadDeadlineMs}, 7 s at the default
 *   declaration).
 * - **The decision is spent on the dialing machine's clock.** libp2p's listener
 *   runs this gate before it answers the multiplexer negotiation the dialer is
 *   waiting on (`libp2p/dist/src/upgrader.js`), and the listener's own
 *   `inboundUpgradeTimeout` is already running while it does; a party-run
 *   relay runs the same gate on the dialer's connection to it. So
 *   {@link relayedDialBudgetMs}, every budget built on it, and the dial limits
 *   cadre states to Optimystic ({@link optimysticDialLimits}) add this deadline
 *   once for each of the {@link DIAL_ADMISSION_DECISIONS} gates a dial passes,
 *   and the listener's limit Optimystic derives contains the called machine's
 *   (the module doc's "Optimystic's deadlines, from the same declaration").
 *   Raising it therefore lengthens every dial budget with it: a slow decision
 *   still fits, and a dial to a peer that is gone takes that much longer to
 *   give up.
 *
 * `CONTROL_READ_RETRY_BUDGET_MS` must stay below this, which
 * `control-read-retry.spec.ts` pins.
 */
// eslint-disable-next-line no-restricted-syntax -- cuts off by design: an expired decision admits a connection only, and the dial budgets add it as a flat allowance; see docs/network/deadlines.md → "Deadlines over Optimystic's reads and commits"
export const ADMISSION_DECISION_TIMEOUT_MS = 2_000;

/**
 * Resolve a host's declared link round trip, falling back to
 * {@link DECLARED_LINK_ROUND_TRIP_MS}.
 *
 * Validated here rather than downstream because nothing downstream would: every consumer
 * multiplies this value into a `setTimeout` deadline, where a zero silently turns a budget into
 * "give up immediately" and a `NaN` turns it into "never time out".
 *
 * Both node bring-up paths call this EAGERLY — `CadreNode.start()`, and
 * `StrandInstanceManager.buildStrandRuntime` behind `addStrand`/`resumeStrand` — so a bad
 * declaration fails the same start that Optimystic's own check on `cohortQueryTimeoutMs` fails.
 * The eager call is what makes that true: every budget derived here is behind a condition (a
 * node with no control storage builds no catch-up, a node with no relay addrs drives no
 * reservation), so waiting for a first consumer would let a broken declaration boot and then
 * throw inside a best-effort path that logs and carries on.
 */
export function resolveLinkRoundTripMs(linkRoundTripMs?: number): number {
	if (linkRoundTripMs === undefined) {
		return DECLARED_LINK_ROUND_TRIP_MS;
	}
	if (!Number.isFinite(linkRoundTripMs) || linkRoundTripMs <= 0) {
		throw new Error(
			`network.linkRoundTripMs must be a finite number of milliseconds above zero, not ${String(linkRoundTripMs)}`
		);
	}
	return linkRoundTripMs;
}

/**
 * Admission decisions a relayed dial may wait on, each on the dialer's clock: a party-run relay's,
 * on the dialer's connection to it (`denyInboundEncryptedConnection`), then the called machine's.
 */
export const DIAL_ADMISSION_DECISIONS = 2;

/**
 * Deadline for OPENING a connection to another machine that may only be reachable through a
 * relay: {@link RELAYED_DIAL_ROUND_TRIPS} at the declared link round trip, which includes opening
 * the dialer's own connection to the relay, plus one {@link ADMISSION_DECISION_TIMEOUT_MS} for
 * each of the {@link DIAL_ADMISSION_DECISIONS} gates that run on this dial's clock.
 * 5 x 3 500 + 2 x 2 000 = 21 500 ms at the default declaration.
 *
 * What it costs: a peer that is truly gone holds each dial this long before it is abandoned — a
 * per-address dial 21.5 s, a control-cohort dial of one peer across its 4 addresses 86 s, and a
 * wake call's two attempts 57 s — of which the relay leg and the relay's decision are 5.5 s per
 * dial. A dial over a relay connection already open, or to a machine that runs no gate (the
 * dedicated relay container, an open-strand node), gets the same budget; the unused part only
 * lengthens a failure there, never a success.
 *
 * A per-field override of a deadline derived from this one
 * (`network.controlCohort.perAddressDialTimeoutMs`, `strandBackfill.dialTimeoutMs`,
 * `DialWakeOptions.timeoutMs`, …) replaces the whole derived value, allowances included.
 */
export function relayedDialBudgetMs(linkRoundTripMs?: number): number {
	return RELAYED_DIAL_ROUND_TRIPS * resolveLinkRoundTripMs(linkRoundTripMs) + DIAL_ADMISSION_DECISIONS * ADMISSION_DECISION_TIMEOUT_MS;
}

/**
 * Deadline for what `dialProtocol` does end to end: OPEN a possibly relayed connection
 * ({@link relayedDialBudgetMs}, admission allowances included) and then NEGOTIATE one protocol
 * on it ({@link PROTOCOL_NEGOTIATION_ROUND_TRIPS} at the declared link round trip). 21 500 +
 * 3 500 = 25 000 ms at the default declaration. The strand formation dial is bounded by this;
 * the one-frame control exchanges bound the negotiation together with their request instead
 * ({@link relayedRequestBudgetMs}).
 */
export function relayedStreamOpenBudgetMs(linkRoundTripMs?: number): number {
	return relayedDialBudgetMs(linkRoundTripMs) + PROTOCOL_NEGOTIATION_ROUND_TRIPS * resolveLinkRoundTripMs(linkRoundTripMs);
}

/**
 * Deadline for one Optimystic commit over connections that are already open:
 * {@link COMMIT_ROUND_TRIPS} at the declared link round trip, 70 000 ms at the default
 * declaration. No admission allowance: a commit dials nothing, so no called machine decides
 * on its clock.
 */
export function commitBudgetMs(linkRoundTripMs?: number): number {
	return COMMIT_ROUND_TRIPS * resolveLinkRoundTripMs(linkRoundTripMs);
}

/**
 * Deadline for one whole relay reservation drive: {@link RELAY_RESERVATION_ROUND_TRIPS} at the
 * declared link round trip, plus two {@link ADMISSION_DECISION_TIMEOUT_MS}.
 * 4 x 3 500 + 2 x 2 000 = 18 000 ms at the default declaration.
 *
 * Two, because a party-run relay is a control node and decides twice on the drive's clock:
 * once for the connection (`denyInboundEncryptedConnection`), then again for the reservation
 * (`denyInboundRelayReservation`), each under the same deadline. The count's slack of 2 round
 * trips over the measured protocol work happens to cover both at the default declaration, but
 * not at a declared round trip under 2 000 ms; counting them makes the budget hold at every
 * declaration.
 */
export function relayReservationBudgetMs(linkRoundTripMs?: number): number {
	return RELAY_RESERVATION_ROUND_TRIPS * resolveLinkRoundTripMs(linkRoundTripMs) + 2 * ADMISSION_DECISION_TIMEOUT_MS;
}

/**
 * Deadline for one request and its answer over a circuit that is already open —
 * {@link CIRCUIT_REQUEST_ROUND_TRIPS} at the declared link round trip, plus
 * `transferAllowanceMs` for the payload's own bytes.
 *
 * The allowance is stated by the caller rather than defaulted, because it is the one half that
 * is NOT a property of the link: a caller that knows its payload states what the payload costs
 * ({@link pushTransferAllowanceMs} for a block push), and a caller whose payload is a few KB
 * states 0 and gets {@link cohortReadDeadlineMs}'s shape.
 */
export function circuitRequestBudgetMs(
	linkRoundTripMs: number | undefined,
	transferAllowanceMs: number
): number {
	return CIRCUIT_REQUEST_ROUND_TRIPS * resolveLinkRoundTripMs(linkRoundTripMs) + transferAllowanceMs;
}

/**
 * Deadline for opening a (possibly relayed) connection and completing one small request on it:
 * {@link relayedDialBudgetMs}, admission allowances included, plus
 * {@link CIRCUIT_REQUEST_ROUND_TRIPS} at the declared link round trip — so
 * {@link RELAYED_REQUEST_ROUND_TRIPS} of link time in all. 21 500 + 2 x 3 500 = 28 500 ms at the
 * default declaration.
 *
 * No transfer allowance, unlike {@link circuitRequestBudgetMs}: the requests this bounds are a few
 * hundred bytes to a few KB, so their bytes cost nothing a round trip does not already cover.
 *
 * A control node also keeps a connection it admitted provisionally this long, at its own
 * declaration, because a cadre invitation redemption is bounded by this budget on the device's
 * side (`membership-connection-gater.ts`, `PROVISIONAL_ADMISSION_DEADLINE_MS`).
 */
export function relayedRequestBudgetMs(linkRoundTripMs?: number): number {
	return relayedDialBudgetMs(linkRoundTripMs) + CIRCUIT_REQUEST_ROUND_TRIPS * resolveLinkRoundTripMs(linkRoundTripMs);
}

/**
 * Deadline for ONE background WebRTC upgrade dial of a peer this node already reaches through a
 * relay (`webrtc-upgrade.ts`): the signalling over that relay
 * ({@link WEBRTC_SIGNALING_ROUND_TRIPS} at the declared link round trip, plus one
 * {@link ADMISSION_DECISION_TIMEOUT_MS} for each of the {@link DIAL_ADMISSION_DECISIONS} gates
 * the signalling connection can pass) and then {@link ICE_NEGOTIATION_ALLOWANCE_MS} for ICE.
 * 9 x 3 500 + 2 x 2 000 + 25 000 = 60 500 ms at the default declaration.
 *
 * The longest budget in this module and the one with the least riding on it: no caller waits for
 * an upgrade dial, and while it runs the relayed connection carries everything. The two
 * constants say why each half is shaped the way it is — in particular why erring long is right
 * here and wrong for every other budget above.
 */
export function webrtcUpgradeDialBudgetMs(linkRoundTripMs?: number): number {
	return WEBRTC_SIGNALING_ROUND_TRIPS * resolveLinkRoundTripMs(linkRoundTripMs)
		+ DIAL_ADMISSION_DECISIONS * ADMISSION_DECISION_TIMEOUT_MS
		+ ICE_NEGOTIATION_ALLOWANCE_MS;
}

/**
 * How long ONE cohort peer gets to answer ONE read-path request — Optimystic's
 * `clusterPolicy.cohortQueryTimeoutMs`, which bounds the latest-revision query a read runs when
 * its local copy may be stale and the archive fetch that follows it.
 *
 * {@link CIRCUIT_REQUEST_ROUND_TRIPS} at the declared link round trip: 2 x 3 500 = 7 000 ms at
 * the default declaration. A read-path request opens a fresh protocol stream over a connection
 * that is already open (`@optimystic/db-p2p`'s `openProtocolStream`), so it costs the protocol
 * negotiation plus the request and its answer, and no dial. No admission allowance either: the
 * called machine decided that when the connection was opened. From `@optimystic/db-p2p` 1.8.0
 * this is the only limit on a consult; before it, a fixed 3 000 ms request dial deadline also
 * bounded the negotiation and cut every consult off first at the supported link.
 *
 * Measured at the supported link on 1.8.0 (2026-09-29, 1 500 ms one-way,
 * `strand-reattach-first-sync-measure.integration.ts`): every consult on a joining machine
 * completed, 6.03-6.05 s after the one before it, which is the two round trips and about 40 ms of
 * work, inside this deadline with about 0.95 s to spare.
 *
 * Stated to Optimystic explicitly rather than left to its own derivation from the same
 * declaration, which counts three round trips (10 500 ms at the default declaration). The
 * headroom over the supported link is already in the declaration (3 500 over 3 000), and the
 * third round trip would lengthen every consult against a peer that is gone, which a joining
 * machine's first sync pays several times over. The plugin's frozen policies have to state it
 * anyway: a host that embeds the plugin without cadre-core declares no link to Optimystic.
 *
 * Optimystic derives its whole-reconcile-pass bound from this value, `max(5 000, 5 x per-peer)`
 * (`db-p2p/src/cluster/cluster-policy.ts`): 35 000 ms at the default declaration.
 *
 * What it costs, against the 5 000 ms that preceded it: a peer that is truly gone holds a read
 * of a block missing locally 7 s instead of 5 s before the read is declined and retried, and a
 * joining machine's first sync runs several such consults. That is why
 * `DEFAULT_STRAND_FIRST_SYNC_TIMEOUT_MS` is re-measured whenever this moves; the bands are on
 * that constant.
 *
 * The plugin declares the same number as `COHORT_READ_DEADLINE_MS` (it cannot import this
 * module), and `link-budget.spec.ts` pins the two equal.
 */
export function cohortReadDeadlineMs(linkRoundTripMs?: number): number {
	return CIRCUIT_REQUEST_ROUND_TRIPS * resolveLinkRoundTripMs(linkRoundTripMs);
}

/** The two `NetworkConfig` fields the per-peer cohort read deadline is settled from. */
export interface DeclaredReadDeadline {
	/** The host's own per-peer read deadline, which wins over the link derivation. */
	cohortQueryTimeoutMs?: number;
	/** The host's declared link round trip, from which the deadline is derived when no explicit one is set. */
	linkRoundTripMs?: number;
}

/**
 * The per-peer cohort read deadline to declare onto a network's cluster policy, or `undefined`
 * for "declare nothing and take the plugin's frozen policy whole". One helper for both policy
 * construction sites (`CadreNode`'s control policy and `StrandInstanceManager`'s strand policy),
 * because the two networks ride one link and must get the same value.
 *
 * An explicit `cohortQueryTimeoutMs` wins over the derivation, so a host that set the deadline
 * by hand keeps it whatever link it declared. With a declared link and no explicit deadline,
 * the deadline is {@link cohortReadDeadlineMs} at that link. With neither, `undefined`: the
 * plugin's frozen policy already carries `COHORT_READ_DEADLINE_MS`, which equals the derivation
 * at the default declaration, and returning `undefined` lets the builders return that frozen
 * object by identity, which existing specs pin.
 */
export function declaredCohortReadDeadlineMs(network?: DeclaredReadDeadline): number | undefined {
	return network?.cohortQueryTimeoutMs
		?? (network?.linkRoundTripMs === undefined ? undefined : cohortReadDeadlineMs(network.linkRoundTripMs));
}

/**
 * How long a machine holds a request open while it waits for a record another machine has
 * already committed to reach it, instead of refusing the request as early
 * (`docs/architecture.md` → "Trust and admission").
 *
 * {@link CIRCUIT_REQUEST_ROUND_TRIPS} at the declared link round trip: 2 x 3 500 = 7 000 ms at
 * the default declaration. What the hold waits for is one record crossing this link once and
 * landing here, and one request with its answer on an open connection is the unit for one
 * crossing — the record was written on a machine that is already connected to the one holding,
 * either directly or through the relay both reach.
 *
 * Why not longer: a hold that outlives the asker's own budget is a timeout on the asker's side,
 * which is worse than a named refusal it can retry. Why not shorter: a shorter hold would not
 * contain one crossing of the supported link. In the measured cases
 * ([#72](https://github.com/gotchoices/sereus/issues/72) and the scenario behind
 * [PR #74](https://github.com/gotchoices/sereus/pull/74)) the record arrived seconds after the
 * refusal, and an asker's retry ladder starts at a second, so the hold has only to cover the
 * first few pointless round trips.
 *
 * Deliberately NOT {@link cohortReadDeadlineMs}, which is the same arithmetic today: what this
 * bounds is a record arriving, not a peer answering a read, and the two must be free to move
 * apart.
 */
export function recordArrivalHoldMs(linkRoundTripMs?: number): number {
	return CIRCUIT_REQUEST_ROUND_TRIPS * resolveLinkRoundTripMs(linkRoundTripMs);
}

/** The two deadlines one peer-join catch-up push needs, each derived from the declared link. */
export interface PeerJoinPushBudget {
	/** Opening the connection to the peer being caught up — a relayed dial, in the worst case. */
	dialTimeoutMs: number;
	/**
	 * The push request and its answer over that connection, for a chunk of `chunkBytes` encoded
	 * bytes. A function of the chunk, not one number, because the transfer half is the chunk's
	 * own cost: see {@link pushTransferAllowanceMs}.
	 */
	responseTimeoutMs: (chunkBytes: number) => number;
}

/**
 * The dial and response deadlines a peer-join catch-up push needs at a declared link. One
 * helper rather than two call-site expressions, because the two construction sites
 * (`CadreNode`'s control catch-up and `StrandInstanceManager`'s per-strand one) and
 * `DEFAULT_PEER_JOIN_BACKFILL` must not drift apart.
 *
 * The response deadline closes over the declaration and is applied per chunk, so one call here
 * serves every push a backfill makes at whatever size: see {@link pushTransferAllowanceMs} for
 * why the chunk is part of the deadline and not just the link.
 */
export function peerJoinPushBudget(linkRoundTripMs?: number): PeerJoinPushBudget {
	return {
		dialTimeoutMs: relayedDialBudgetMs(linkRoundTripMs),
		responseTimeoutMs: (chunkBytes: number) =>
			circuitRequestBudgetMs(linkRoundTripMs, pushTransferAllowanceMs(chunkBytes))
	};
}

/** The connection limits cadre states to Optimystic on every node it builds, beside the declared link. */
export interface OptimysticDialLimits {
	/** `NodeOptions.connectionManager`: libp2p's limit on one address of a dial, and on a dial that carries no signal. */
	connectionManager: Required<Pick<Libp2pConnectionLimits, 'addressDialTimeout' | 'dialTimeout'>>;
	/** `NodeOptions.rpcDeadlines`: the dial deadline of every Optimystic request. */
	rpcDeadlines: Pick<RpcDeadlineDefaults, 'dialTimeoutMs'>;
}

/**
 * The three limits that cover opening a connection, as cadre states them to Optimystic on the
 * control node and every strand node: Optimystic's own derivation from the declared link
 * (`resolveLinkDeadlines`), which is link time only, plus one {@link ADMISSION_DECISION_TIMEOUT_MS}
 * for each of the {@link DIAL_ADMISSION_DECISIONS} gates the open runs through. 39 000 ms per
 * address, 39 000 ms per dial and a 42 500 ms request dial at the default declaration.
 *
 * Built on Optimystic's derivation rather than restating its round-trip counts, so a change to
 * them reaches every node without an edit here. `dialTimeout` stays at least `addressDialTimeout`,
 * as Optimystic's derivation has it, because both take the same addition. The request dial stays
 * one round trip longer than `addressDialTimeout`, also as Optimystic derives them, although
 * Optimystic's `rpcDeadlines` doc asks for it to be no longer: that round trip is the stream
 * negotiation after the connection opens, which the per-address limit does not cover.
 *
 * The listener's `inboundUpgradeTimeout` and the request response deadline are left to Optimystic:
 * the listener's timer runs over its own upgrade and its own decision only (the module doc's
 * "Optimystic's deadlines, from the same declaration"), and a response waits on no gate.
 *
 * The declaration is resolved first, so an invalid one fails with cadre's message. A round trip
 * above Optimystic's `MAX_LINK_ROUND_TRIP_MS` throws from Optimystic, here.
 */
export function optimysticDialLimits(linkRoundTripMs?: number): OptimysticDialLimits {
	const derived = resolveLinkDeadlines(resolveLinkRoundTripMs(linkRoundTripMs));
	const decisionsMs = DIAL_ADMISSION_DECISIONS * ADMISSION_DECISION_TIMEOUT_MS;
	return {
		connectionManager: {
			addressDialTimeout: derived.addressDialTimeoutMs + decisionsMs,
			dialTimeout: derived.libp2pDialTimeoutMs + decisionsMs
		},
		rpcDeadlines: { dialTimeoutMs: derived.dialTimeoutMs + decisionsMs }
	};
}
