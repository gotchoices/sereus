import { describe, it, expect } from 'vitest';
import { resolveLinkDeadlines } from '@optimystic/db-p2p';
import { COHORT_READ_DEADLINE_MS } from '@serfab/quereus-plugin-sereus';
import {
	ADMISSION_DECISION_TIMEOUT_MS,
	CIRCUIT_DIAL_ROUND_TRIPS,
	CIRCUIT_REQUEST_ROUND_TRIPS,
	COMMIT_ROUND_TRIPS,
	DECLARED_LINK_ROUND_TRIP_MS,
	DIAL_ADMISSION_DECISIONS,
	ICE_NEGOTIATION_ALLOWANCE_MS,
	PROTOCOL_NEGOTIATION_ROUND_TRIPS,
	PUSH_TRANSFER_FLOOR_MS,
	PUSH_TRANSFER_MS_PER_KIB,
	RELAYED_DIAL_ROUND_TRIPS,
	RELAYED_REQUEST_ROUND_TRIPS,
	RELAY_RESERVATION_ROUND_TRIPS,
	WEBRTC_SIGNALING_ROUND_TRIPS,
	circuitRequestBudgetMs,
	cohortReadDeadlineMs,
	commitBudgetMs,
	declaredCohortReadDeadlineMs,
	peerJoinPushBudget,
	pushTransferAllowanceMs,
	relayReservationBudgetMs,
	relayedDialBudgetMs,
	relayedRequestBudgetMs,
	relayedStreamOpenBudgetMs,
	resolveLinkRoundTripMs,
	webrtcUpgradeDialBudgetMs
} from '../src/link-budget.js';

/**
 * The derivation itself — a measured round-trip count times one declared round trip, plus a flat
 * allowance per admission decision the operation may wait on, and a host's own declaration
 * winning over the default. The COUNTS are not asserted against literal
 * milliseconds here on purpose: the point of the module is that the numbers move together, so a
 * case that re-spelled 8000 would have to be edited by the very change it is supposed to guard.
 *
 * The measurement the counts come from is `relayed-dial-cost-by-latency.integration.ts`
 * (opt-in). Nothing here dials anything.
 */
describe('link budgets', () => {
	it('multiplies each operation\'s round-trip count by the declared link round trip, plus its admission decisions', () => {
		const dialDecisionsMs = DIAL_ADMISSION_DECISIONS * ADMISSION_DECISION_TIMEOUT_MS;
		expect(relayedDialBudgetMs()).toBe(RELAYED_DIAL_ROUND_TRIPS * DECLARED_LINK_ROUND_TRIP_MS + dialDecisionsMs);
		expect(relayReservationBudgetMs()).toBe(RELAY_RESERVATION_ROUND_TRIPS * DECLARED_LINK_ROUND_TRIP_MS + 2 * ADMISSION_DECISION_TIMEOUT_MS);
		expect(relayedRequestBudgetMs()).toBe(RELAYED_REQUEST_ROUND_TRIPS * DECLARED_LINK_ROUND_TRIP_MS + dialDecisionsMs);
		expect(relayedStreamOpenBudgetMs()).toBe((RELAYED_DIAL_ROUND_TRIPS + PROTOCOL_NEGOTIATION_ROUND_TRIPS) * DECLARED_LINK_ROUND_TRIP_MS + dialDecisionsMs);
		expect(commitBudgetMs()).toBe(COMMIT_ROUND_TRIPS * DECLARED_LINK_ROUND_TRIP_MS);

		// A host that declares a slower link moves the round-trip part of every budget at once,
		// which is the whole reason the declaration exists. The admission allowance is local
		// decision time, so it stays flat.
		const declared = 3 * DECLARED_LINK_ROUND_TRIP_MS;
		const added = declared - DECLARED_LINK_ROUND_TRIP_MS;
		expect(relayedDialBudgetMs(declared) - relayedDialBudgetMs()).toBe(RELAYED_DIAL_ROUND_TRIPS * added);
		expect(relayReservationBudgetMs(declared) - relayReservationBudgetMs()).toBe(RELAY_RESERVATION_ROUND_TRIPS * added);
		expect(relayedRequestBudgetMs(declared) - relayedRequestBudgetMs()).toBe(RELAYED_REQUEST_ROUND_TRIPS * added);
	});

	it('scales only the signalling part of a WebRTC upgrade dial, leaving ICE\'s allowance flat', () => {
		// ICE's connectivity checks cross the two networks' own paths, not the relay the
		// signalling went over, so a slow-link declaration must not inflate them — the same
		// separation a push's bytes get, and the reason the upgrade budget is the one place in
		// this module where erring long is correct (nothing waits on the dial).
		const dialDecisionsMs = DIAL_ADMISSION_DECISIONS * ADMISSION_DECISION_TIMEOUT_MS;
		const atDefault = webrtcUpgradeDialBudgetMs();
		expect(atDefault).toBe(
			WEBRTC_SIGNALING_ROUND_TRIPS * DECLARED_LINK_ROUND_TRIP_MS + dialDecisionsMs + ICE_NEGOTIATION_ALLOWANCE_MS
		);
		expect(webrtcUpgradeDialBudgetMs(2 * DECLARED_LINK_ROUND_TRIP_MS) - atDefault)
			.toBe(WEBRTC_SIGNALING_ROUND_TRIPS * DECLARED_LINK_ROUND_TRIP_MS);

		// The allowance is what keeps the deadline a backstop rather than the thing that ends an
		// attempt: a failing ICE negotiation gives up by itself after about 23 s, so no
		// declaration may put the budget's ICE half below that.
		expect(ICE_NEGOTIATION_ALLOWANCE_MS).toBeGreaterThan(23_000);
	});

	it("budgets a catch-up push from the chunk's own bytes, and scales only its latency half with the link", () => {
		// Two independent halves, and the formula a future reader would otherwise have to
		// re-derive from three constants. The transfer half is bandwidth and receiver work, so it
		// must grow with the CHUNK and not with the declared link; the latency half is the
		// opposite. One flat deadline for every chunk is what discarded a whole store
		// (`complete/catch-up-push-never-runs-during-a-closed-strand-join`): a chunk carrying a
		// whole 69-block store got the same 13 000 ms a one-block chunk did.
		const small = peerJoinPushBudget().responseTimeoutMs(1024);
		const large = peerJoinPushBudget().responseTimeoutMs(256 * 1024);
		const latency = CIRCUIT_REQUEST_ROUND_TRIPS * DECLARED_LINK_ROUND_TRIP_MS;

		expect(small).toBe(latency + PUSH_TRANSFER_FLOOR_MS + PUSH_TRANSFER_MS_PER_KIB);
		expect(large - small).toBe(255 * PUSH_TRANSFER_MS_PER_KIB);

		// Doubling the declared link moves the latency half and nothing else.
		const slowLink = peerJoinPushBudget(2 * DECLARED_LINK_ROUND_TRIP_MS).responseTimeoutMs(256 * 1024);
		expect(slowLink - large).toBe(latency);

		// A part-KiB chunk rounds UP, so no chunk is ever budgeted the floor alone.
		expect(pushTransferAllowanceMs(1)).toBe(PUSH_TRANSFER_FLOOR_MS + PUSH_TRANSFER_MS_PER_KIB);
		expect(circuitRequestBudgetMs(DECLARED_LINK_ROUND_TRIP_MS, 0)).toBe(latency);
	});

	it('gets a listener limit from Optimystic that outlasts the part of a relayed dial its clock covers, at every declared link', () => {
		// cadre states its declared link to Optimystic and adds its admission decisions only to
		// the dialer's limits (`optimysticDialLimits`), so the listener's `inboundUpgradeTimeout`
		// is Optimystic's derivation: five round trips with a 10 000 ms floor. Its timer starts
		// when the relay hands it the inbound circuit, so it never runs over the dialer's relay
		// connection or the relay's decision: it must contain the circuit leg and its own
		// decision, not the whole of `relayedDialBudgetMs`. A listener limit below that discards
		// connections the dialer still accepts, silently. The two formulas meet at 2 000 ms,
		// where Optimystic's floor hands over to its multiple, so the declarations straddle it.
		for (const linkRoundTripMs of [1, 500, 1999, 2000, 2001, DECLARED_LINK_ROUND_TRIP_MS, 10_000, 100_000]) {
			const listenerClockMs = CIRCUIT_DIAL_ROUND_TRIPS * linkRoundTripMs + ADMISSION_DECISION_TIMEOUT_MS;
			expect(resolveLinkDeadlines(linkRoundTripMs).inboundUpgradeTimeoutMs).toBeGreaterThanOrEqual(listenerClockMs);
		}
	});

	it('declares the plugin\'s cohort read deadline equal to the derivation at the default link', () => {
		// The one fact two packages must agree on. The plugin cannot import cadre-core, so it
		// spells the same arithmetic as a number, and nothing else would catch the two drifting
		// apart: a host that declares no link takes the plugin's frozen policy whole, and a host
		// that declares one takes the derivation, so a drift would give two hosts on the same
		// link two different deadlines.
		expect(COHORT_READ_DEADLINE_MS).toBe(cohortReadDeadlineMs());
	});

	it('settles the policy deadline as explicit, else derived from a declared link, else nothing', () => {
		// `undefined` with nothing declared is load-bearing: it is what lets the policy builders
		// return the frozen constant by identity, which the control-node options and plugin
		// specs pin. An explicit deadline wins over the link, so a host that set it by hand is
		// not overridden by declaring its link too.
		expect(declaredCohortReadDeadlineMs(undefined)).toBeUndefined();
		expect(declaredCohortReadDeadlineMs({})).toBeUndefined();
		expect(declaredCohortReadDeadlineMs({ linkRoundTripMs: 1000 })).toBe(cohortReadDeadlineMs(1000));
		expect(declaredCohortReadDeadlineMs({ cohortQueryTimeoutMs: 12_000, linkRoundTripMs: 1000 })).toBe(12_000);
	});

	it('refuses a declaration that is not a finite number above zero', () => {
		// Every consumer multiplies this into a setTimeout deadline, where 0 means "give up at
		// once" and NaN means "never time out" — both silent. So it fails loudly instead.
		for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => resolveLinkRoundTripMs(bad)).toThrow(/linkRoundTripMs/);
		}
		expect(resolveLinkRoundTripMs(undefined)).toBe(DECLARED_LINK_ROUND_TRIP_MS);
		expect(resolveLinkRoundTripMs(1234)).toBe(1234);
	});
});
