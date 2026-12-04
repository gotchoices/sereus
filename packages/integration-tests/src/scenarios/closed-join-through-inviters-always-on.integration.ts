/**
 * A closed-strand join answered by the INVITER'S always-on machine after the inviter's phone has
 * gone away: the case an invitation's bootstrap list exists for, and which the topology map lists
 * under "Not covered" ("Joining through a sibling of the inviter",
 * `debt-join-through-a-sibling-machine-unscenarioed`).
 *
 * Reported from an app (gotchoices/sereus#72 and its follow-up comments) against a cadre-host
 * 2.0.0 node on a VPS: with the inviter's phone off, a closed join either was refused at
 * formation (`host-strand-unavailable`, "Strand membership invitation unavailable") or was
 * admitted and then not seated for 15 minutes (the admission presenter's sweep). Both depend on
 * timing: on loopback they mostly pass, over a real link they mostly fail. This file is the
 * repro, with the link's latency injected (`harness/ws-latency.ts`) so it runs anywhere.
 *
 * ── Topology ──
 *
 *   RELAY    — a dedicated relay (`harness/dedicated-relay.ts`).
 *   PHONE    — the inviting party's genesis owner, `nodeClass: 'device'`, as an app on a phone.
 *              It listens on loopback, as in `strand-always-on-replica-hosts-cross-party-join`, so
 *              the always-on machine enrolls over a direct dial; what is under test starts after.
 *   ALWAYS-ON — the inviting party's second machine, `nodeClass: 'server'`,
 *              `hostUnclaimedStrands: true`, enrolled by the phone over the production
 *              membership path (`authorizePeer` + seed), as a cadre-host node the phone claimed.
 *   JOINER   — another party's phone, relay-only.
 *
 * ── Flow ──
 *
 * 1. The phone founds a CLOSED strand, publishes a formation invitation bound to it, and makes
 *    one app write.
 * 2. It waits until a commit of the strand is held by another machine (`strand:commit-held`, or
 *    a commit reported `heldElsewhere`). There is no readiness signal for an invitation in
 *    cadre-core, so this is what an app shows as "ready to hand out" today
 *    (`@serfab/cadre-client`'s `invitationReadinessStore`). `INVITER_LINGER_MS` keeps the phone
 *    on longer, for comparison.
 * 3. The phone stops, as an app goes to the background.
 * 4. The joiner redeems the invitation (retrying a retryable refusal for
 *    {@link FORMATION_PATIENCE_MS}, as an app does), launches the strand, and must become
 *    writable and commit within {@link WRITABLE_MS}, with the phone still off.
 *
 * Every step's time is logged, with the always-on machine's state at the moment the phone goes.
 *
 * ── Arms ──
 *
 * Loopback; a 150 ms link (`it.fails`: see the arm); and a 20 ms per-frame cap with the event loop
 * 70% busy, where "ready to hand out" fires while the always-on machine's copy is still syncing with
 * no database (the join still completes on master, by its retries). `READY=all-held` waits instead
 * until every commit the phone made on the strand (founding included) is held by another machine;
 * in every arm the always-on machine's copy was then active with its database, and the join
 * completed with the phone gone, i.e. "the cadre holds all of the strand" is a sound condition for
 * an inviter to leave (on the 150 ms link it still waits for the discovery backstop). `WS_SEND_DELAY_MS` /
 * `WS_SEND_DELAY_MODE` pin the link for a sweep, as for every scenario using the shim; `READY_MS`
 * stretches the wait for "ready to hand out" (default 180 s).
 */

import { describe, expect, it, onTestFinished } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { CadreNode, FormationRejectedError, FormationUnreachableError, describeThrown, generateStrandMemberKey } from '@serfab/cadre-core';
import type { FormStrandResult, StrandRow } from '@serfab/cadre-core';
import {
	controlNodeConfig,
	createSignedSAppConfig,
	connectionsTo,
	installWsLatency,
	occupyEventLoop,
	makeOwnOwner,
	startDedicatedRelay,
	waitForCadrePeerConverged,
	waitUntil,
	type DedicatedRelay,
	type WsLatencyOptions,
} from '../harness/index.js';

const SCHEMA = `
table Message (
    Id text primary key,
    Body text
);
`;

const SAPP_ID = 'sapp-closed-join-through-always-on';
const YEAR_MS = 365 * 24 * 3600_000;

/** How long the phone waits for a commit of the strand to be held elsewhere ("ready to hand out"). */
const READY_MS = Number(process.env.READY_MS ?? 180_000);
/**
 * What "ready to hand out" waits for. `one-held` (default): a commit of the strand held by another
 * machine, as `@serfab/cadre-client` infers it today. `all-held`: every commit the phone made on
 * the strand, from founding on, reported held by another machine (`heldElsewhere`, or
 * `strand:commit-held` later) -- a strand-level durability an app could build from per-commit
 * reports.
 */
const READY_MODE = process.env.READY === 'all-held' ? 'all-held' : 'one-held';
/** How long the joiner keeps retrying a retryable formation refusal, as an app does (chat: 60 s). */
const FORMATION_PATIENCE_MS = 60_000;
const FORMATION_RETRY_MS = 3_000;
/** How long the joiner may take to become writable after formation, with the phone off. */
const WRITABLE_MS = 180_000;
/** Enrollment and the always-on machine's launch of the strand. */
const CONVERGE_MS = 60_000;

/** Phone stays on this long after "ready to hand out" before stopping. Default 0: it goes at once. */
const INVITER_LINGER_MS = Number(process.env.INVITER_LINGER_MS ?? 0);

function since(t0: number): string {
	return `${((Date.now() - t0) / 1000).toFixed(1)} s`;
}

interface Arm {
	label: string;
	latency?: WsLatencyOptions;
	/** Keep the event loop this busy (0..1), as a phone or a small VPS mostly occupied. */
	eventLoopBusy?: number;
}

async function runClosedJoinThroughAlwaysOn(arm: Arm): Promise<void> {
	const link = arm.latency === undefined ? undefined : installWsLatency(arm.latency);
	const release = arm.eventLoopBusy ? occupyEventLoop(arm.eventLoopBusy) : undefined;
	onTestFinished(() => { release?.(); link?.restore(); });
	const label = (link ? `${link.delayMs} ms ${link.mode}` : arm.label) + (arm.eventLoopBusy ? `, event loop ${arm.eventLoopBusy * 100}% busy` : '');
	const log = (line: string) => console.log(`[closed-join-through-always-on ${label}] ${line}`);
	const nodes: CadreNode[] = [];
	let relay: DedicatedRelay | undefined;
	try {
		const runTag = Date.now();
		const strandId = `strand-closed-join-always-on-${runTag}`;
		const sApp = createSignedSAppConfig(SCHEMA, '0.1.0');
		relay = await startDedicatedRelay();
		const relayOnly = { listenAddrs: [] as string[], relayAddrs: [relay.dialAddr] };

		// ── The inviting party: the phone, then its always-on machine ──
		const partyId = `closed-join-inviter-${runTag}`;
		const phone = new CadreNode(controlNodeConfig({ partyId, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device' }));
		nodes.push(phone);
		await phone.start();
		const { publicKey: ownerKey } = await makeOwnOwner(phone);
		const phonePeerId = phone.peerId!.toString();
		await waitUntil(async () => {
			const rec = await phone.getControlDatabase()!.queryPeerRecord(phonePeerId);
			return !!rec && rec.addrs.length > 0;
		}, { timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the phone self-registers a CadrePeer row with addresses' });

		const alwaysOnKey = await generateKeyPair('Ed25519');
		const alwaysOnPeerId = peerIdFromPrivateKey(alwaysOnKey).toString();
		await phone.authorizePeer(alwaysOnPeerId);
		const alwaysOn = new CadreNode(controlNodeConfig({
			partyId, privateKey: alwaysOnKey, nodeClass: 'server', hostUnclaimedStrands: true,
			// The watcher's production backstop (5 min): the launch rides the table-change event.
			relayAddrs: [relay.dialAddr], pinnedOwnerKeys: [ownerKey],
		}));
		nodes.push(alwaysOn);
		await alwaysOn.start();
		const applied = await alwaysOn.applySeed(await phone.createSeed());
		if (!applied.success) throw new Error(`the always-on machine refused the phone's seed: ${JSON.stringify(applied)}`);
		// Either side may have dialed: the phone is relay-only.
		await waitUntil(() => connectionsTo(alwaysOn, phonePeerId).length > 0, {
			timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the always-on machine holds a control connection to the phone',
		});
		await waitForCadrePeerConverged(alwaysOn.getControlDatabase()!, phonePeerId, {
			timeoutMs: CONVERGE_MS, description: "the always-on machine holds the phone's CadrePeer row",
		});
		log(`inviting party: phone ${phonePeerId}, always-on ${alwaysOnPeerId}`);

		// ── 1. Found, invite, write ──
		const t0 = Date.now();
		const held = new Set<string>();
		// Every commit the phone makes on the strand, by transaction id: held elsewhere yet?
		const commits = new Map<string, boolean>();
		phone.on('strand:commit-durability', (d) => {
			if (d.strandId !== strandId) return;
			if (d.heldElsewhere) held.add(d.strandId);
			commits.set(d.transactionId, d.heldElsewhere || commits.get(d.transactionId) === true);
		});
		phone.on('strand:commit-held', (d) => {
			if (d.strandId !== strandId) return;
			held.add(d.strandId);
			commits.set(d.transactionId, true);
		});
		const allHeld = () => commits.size > 0 && [...commits.values()].every(Boolean);
		const commitTally = () => `${[...commits.values()].filter(Boolean).length} of ${commits.size} commit(s) held elsewhere`;
		const founded = await phone.foundStrand({ strandId, type: 'c', memberPrivateKey: await generateStrandMemberKey(), sAppConfig: sApp });
		const invitation = await phone.createOpenInvitation(SAPP_ID, YEAR_MS);
		await phone.publishFormationInvite(invitation.token, SAPP_ID, { strandId, expiresAtMs: Date.now() + YEAR_MS, totalUses: 1 });
		// The invitation names the always-on machine, as an app's does (`@serfab/cadre-client`
		// plans the list: cadre-core's own leaves out a machine enrolled moments before, and names
		// the phone, which will be off).
		const encoded = phone.encodeInvitation({ ...invitation, bootstrap: alwaysOn.getMultiaddrs().map(String) });
		await founded.instance.database!.getDatabase().exec("insert into App.Message (Id, Body) values ('m1', 'hello')");
		log(`founded, invited and wrote after ${since(t0)}; the invitation names the always-on machine's ${alwaysOn.getMultiaddrs().length} address(es)`);

		// ── 2. "Ready to hand out" ──
		try {
			await waitUntil(() => (READY_MODE === 'all-held' ? allHeld() : held.has(strandId)), {
				timeoutMs: READY_MS, intervalMs: 100,
				description: READY_MODE === 'all-held' ? 'every commit of the strand held by another machine' : 'a commit of the strand held by another machine',
			});
		} catch (err) {
			const copy = alwaysOn.getStrands().get(strandId);
			log(`never ready to hand out (${READY_MODE}, ${commitTally()}): the always-on machine has ${alwaysOn.getDiscoveredStrands().has(strandId) ? 'discovered' : 'not discovered'} the strand; `
				+ `its copy: ${copy?.status ?? 'not running'}, database ${!!copy?.database}, peers ${copy?.connectedPeers ?? '-'}`);
			throw err;
		}
		const instance = alwaysOn.getStrands().get(strandId);
		log(`ready to hand out (${READY_MODE}) after ${since(t0)}: ${commitTally()}; the always-on machine's copy: `
			+ `${instance?.status ?? 'not running'}, database ${!!instance?.database}`);
		if (INVITER_LINGER_MS > 0) {
			log(`the phone stays on ${INVITER_LINGER_MS} ms more`);
			await new Promise<void>(r => setTimeout(r, INVITER_LINGER_MS));
			const later = alwaysOn.getStrands().get(strandId);
			log(`... the always-on machine's copy: ${later?.status ?? 'not running'}, database ${!!later?.database}`);
		}

		// ── 3. The phone goes ──
		await phone.stop();
		log('the phone is off');

		// ── 4. The joiner ──
		const joinerParty = `closed-join-joiner-${runTag}`;
		const joiner = new CadreNode(controlNodeConfig({ partyId: joinerParty, privateKey: await generateKeyPair('Ed25519'), nodeClass: 'device', ...relayOnly }));
		nodes.push(joiner);
		await joiner.start();
		await makeOwnOwner(joiner);

		const tForm = Date.now();
		let formResult: FormStrandResult | undefined;
		let refusals = 0;
		while (!formResult) {
			try {
				formResult = await joiner.formStrand(joiner.decodeInvitation(encoded), { partyId: joinerParty, purpose: 'closed join through the inviter\'s always-on machine' });
			} catch (err) {
				const retryable = (err instanceof FormationRejectedError || err instanceof FormationUnreachableError) && err.retryable;
				if (!retryable || Date.now() - tForm + FORMATION_RETRY_MS > FORMATION_PATIENCE_MS) {
					log(`formation failed after ${since(tForm)} and ${refusals} retryable refusal(s): ${describeThrown(err)}`);
					throw err;
				}
				refusals++;
				if (refusals === 1) log(`formation refused (${err instanceof FormationRejectedError ? err.code : 'unreachable'}: ${(err as Error).message}); retrying for up to ${FORMATION_PATIENCE_MS / 1000} s`);
				await new Promise<void>(r => setTimeout(r, FORMATION_RETRY_MS));
			}
		}
		log(`formed after ${since(tForm)} (${refusals} retryable refusal(s) first)`);

		const strandRow: StrandRow = { Id: strandId, MemberPrivateKey: formResult.memberPrivateKey ?? null, Type: 'c', FounderOwnerKey: null, FounderPeerId: null };
		const tAttach = Date.now();
		await joiner.addStrand({ strandRow, sAppConfig: sApp, awaitFirstSync: false });
		const joined = await joiner.whenStrandWritable(strandId, { timeoutMs: WRITABLE_MS });
		log(`writable after ${since(tAttach)}, with the phone off`);
		await joined.database!.getDatabase().exec("insert into App.Message (Id, Body) values ('m2', 'hello from the joiner')");
		log(`the joiner committed; ${since(t0)} from founding`);
		expect(joined.status).toBe('active');
	} finally {
		for (const node of nodes.reverse()) await node.stop().catch(() => {});
		await relay?.stop().catch(() => {});
		release?.();
		link?.restore();
	}
}

describe("a closed join answered by the inviter's always-on machine, the inviter gone", () => {
	it('loopback', async () => {
		await runClosedJoinThroughAlwaysOn({ label: 'loopback' });
	}, 600_000);

	// FAILS on master 2e17d993: on this link the always-on machine does not discover the newly founded
	// strand until the strand watcher's 5-minute backstop (`DEFAULT_STRAND_WATCH_BACKSTOP_MS`): the
	// replicated `Strand` row's table-change event does not launch it. With READY_MS=420000 it is
	// discovered at ~300 s and the join then completes. Drop `.fails` when discovery no longer waits
	// for the backstop.
	it.fails('a 150 ms link (pipelined)', async () => {
		await runClosedJoinThroughAlwaysOn({ label: '150 ms', latency: { delayMs: 150, mode: 'pipelined' } });
	}, 600_000);

	it('a 20 ms per-frame cap (serial), event loop 70% busy', async () => {
		await runClosedJoinThroughAlwaysOn({ label: '20 ms serial', latency: { delayMs: 20, mode: 'serial' }, eventLoopBusy: 0.7 });
	}, 1_200_000);
});
