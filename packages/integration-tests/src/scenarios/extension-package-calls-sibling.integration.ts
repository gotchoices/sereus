/**
 * A loaded package reaching the same package on the party's other machine
 * (docs/cadre/extensions.md → "Packages an operator loads on a machine").
 *
 * ── The machines ──
 *
 * One party of two machines on file-backed storage (an extension's write queue needs a durable
 * journal). A is the owner (`server`); B is admitted with a delivered seed. Both machines' operators
 * loaded the same package, which serves an echo protocol and records every change of its
 * machine's reachable siblings. The party installs the extension from A.
 *
 * ── What it is evidence for ──
 *
 *  1. **A package's `siblings()` names the party's other machine once it is reachable,** and its
 *     change listener heard it.
 *  2. **`call` reaches the same package there and returns its reply,** over the connection the
 *     machines already hold.
 *  3. **When that machine stops, the listener hears it leave,** and a call to it is refused rather
 *     than left waiting.
 *
 * Which calls are refused before any stream (a peer outside the party's machines, a stopped
 * package) and the caller's deadline are cadre-core's own specs, over fakes.
 *
 * ── Running it ──
 *
 *   yarn workspace @serfab/integration-tests exec vitest run extension-package-calls-sibling
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { PrivateKey } from '@libp2p/interface';
import type { OpenNodeStorage } from '@optimystic/db-p2p';
import { fileNodeStorage } from '@optimystic/db-p2p-storage-fs';
import { CadreNode, EXTENSION_SCHEMA_VERSION_TAG, NODE_EXTENSION_API_VERSION } from '@serfab/cadre-core';
import type { ExtensionDefinition, NodeExtensionContext, NodeExtensionEntry } from '@serfab/cadre-core';
import {
	admitMember,
	captureRawStorage,
	controlNodeConfig,
	createTestOwnerKey,
	makeOwnOwner,
	waitForCohortOn,
	waitUntil,
} from '../harness/index.js';

const ECHO: ExtensionDefinition = {
	id: 'echo',
	schemaVersion: 1,
	schema: `
		declare schema echo {
			table Setting (
				Name text primary key,
				Value text
			) with tags ("${EXTENSION_SCHEMA_VERSION_TAG}" = 1);
		}
	`,
};

const ECHO_PROTOCOL = 'echo/1.0.0';
/** Bring-up of two control nodes, the seed and the cohort forming over loopback. */
const STARTUP_MS = 60_000;
/** An install, a package's start, or a connection change reaching a package. */
const CONVERGE_MS = 60_000;
const CASE_MS = 300_000;
const RECONCILE_MS = 2_000;

/** One machine's package, as the test sees it: its context, and every sibling set it heard. */
interface PackageRun {
	context?: NodeExtensionContext;
	readonly heard: string[][];
}

/** The package each operator loads: it answers with the request's bytes reversed, and keeps what it heard. */
function echoPackage(run: PackageRun): NodeExtensionEntry {
	return {
		module: '@example/echo',
		exports: {
			hostApiVersion: NODE_EXTENSION_API_VERSION,
			definition: ECHO,
			async start(context) {
				await context.registerProtocol(ECHO_PROTOCOL, (request) => Uint8Array.from([...request].reverse()));
				context.onSiblingsChanged((siblings) => run.heard.push([...siblings]));
				run.context = context;
			},
		},
	};
}

interface Machine {
	readonly label: string;
	readonly key: PrivateKey;
	readonly peerId: string;
	readonly run: PackageRun;
	node?: CadreNode;
}

async function drawMachine(label: string): Promise<Machine> {
	const key = await generateKeyPair('Ed25519');
	return { label, key, peerId: peerIdFromPrivateKey(key).toString(), run: { heard: [] } };
}

describe('A loaded package and the party\'s other machine', () => {
	it('sees it, calls the same package there, and hears it leave', async () => {
		const partyId = `ext-sibling-${Date.now()}`;
		const ownerKey = createTestOwnerKey();
		const home = mkdtempSync(join(tmpdir(), 'sereus-ext-sibling-'));
		const opened: OpenNodeStorage[] = [];
		const [A, B] = await Promise.all([drawMachine('A'), drawMachine('B')]);
		const build = (m: Machine, nodeClass: 'server' | 'device') => new CadreNode(controlNodeConfig({
			partyId, privateKey: m.key, nodeClass, pinnedOwnerKeys: [ownerKey.publicKey], reconcileMs: RECONCILE_MS,
			storageProvider: captureRawStorage((scope) => {
				const storage = fileNodeStorage(join(home, m.label, scope));
				opened.push(storage);
				return storage;
			}).open,
			extensions: [echoPackage(m.run)],
		}));
		try {
			A!.node = build(A!, 'server');
			await A!.node.start();
			await makeOwnOwner(A!.node, 'ext-sibling-owner', ownerKey);
			B!.node = build(B!, 'device');
			await B!.node.start();
			await B!.node.enableSeedListener();
			await admitMember(A!.node, { node: B!.node, peerId: B!.peerId, key: B!.key }, STARTUP_MS);
			for (const m of [A!, B!]) {
				await waitForCohortOn(m.node!.getControlNode()!, 2, {
					label: `machine ${m.label}`, timeoutMs: STARTUP_MS, intervalMs: 250,
					description: `machine ${m.label}'s control cohort spans both machines`,
				});
			}

			await A!.node.installExtension(ECHO);
			await waitUntil(() => A!.run.context !== undefined && B!.run.context !== undefined, {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'the package is running on both machines',
			});

			// ── 1. Each package names the other machine ──
			await waitUntil(() => A!.run.context!.siblings().includes(B!.peerId) && B!.run.context!.siblings().includes(A!.peerId), {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: 'each package names the other machine as a sibling',
			});
			expect(A!.run.context!.siblings()).toEqual([B!.peerId]);

			// ── 2. A call reaches the package on B ──
			const reply = await A!.run.context!.call(B!.peerId, ECHO_PROTOCOL, Uint8Array.of(1, 2, 3));
			expect([...reply]).toEqual([3, 2, 1]);

			// ── 3. B stops: A's package hears it leave, and a call to it is refused ──
			const heardBefore = A!.run.heard.length;
			await B!.node.stop();
			B!.node = undefined;
			await waitUntil(() => A!.run.context!.siblings().length === 0, {
				timeoutMs: CONVERGE_MS, intervalMs: 250, description: "A's package no longer names B",
			});
			expect(A!.run.heard.slice(heardBefore).at(-1), 'the listener heard B leave').toEqual([]);
			await expect(A!.run.context!.call(B!.peerId, ECHO_PROTOCOL, Uint8Array.of(1))).rejects.toThrow(/not one of the party's machines/);
		} finally {
			await Promise.allSettled([B!.node?.stop(), A!.node?.stop()]);
			await Promise.allSettled(opened.map((storage) => storage.close()));
			rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
		}
	}, CASE_MS);
});
