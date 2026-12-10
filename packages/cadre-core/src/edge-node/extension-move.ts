/**
 * Carrying the control database extensions of the party this app founded into the party it joins
 * (docs/cadre/apps.md → "The app's extensions move as rows").
 *
 * The sibling of `strand-move.ts` in this directory, and it works the same way: the app runs one
 * node, so cadre-core's two ends run on two nodes one after the other — `exportExtensionBundle` on
 * the left party's node before the switch, `adoptExtensionBundle` on the joined party's node once
 * the app's key is wired as an owner there. Between them the bundle is kept here, one record per
 * left party, so a join killed partway finishes the move on a later start.
 *
 * The record is in the NODE-LOCAL store, not the key store the strand bundle uses: an extension's
 * rows carry no secret the party does not already replicate in plaintext to every one of its
 * machines, and they are far larger than the key store is sized for (`extensionMoveKvKey`).
 */

import { adoptExtensionBundle, ExtensionMoveNotOwnerError, exportExtensionBundle } from '../extension-move.js';
import type { ExtensionBundle, ExtensionMoveReport } from '../extension-move.js';
import type { CadreNode } from '../cadre-node.js';
import { extensionMoveKvKey, type NodeLocalKv } from './node-local.js';
import { deferredOutcome, type MoveDeferral } from './strand-move.js';

/** How a join's extension move settled: `JoinCadreResult.extensionMove`. */
export type ExtensionMoveOutcome =
	/** Adopted. `partial`: an extension under `report.extensions` is `failed`, which the next start retries. */
	| { state: 'done' | 'partial'; report: ExtensionMoveReport }
	| MoveDeferral;

/** An extension move still waiting: the `extensionIds` arm of `EdgeNode.pendingStrandMove`. */
export interface PendingExtensionMove {
	fromPartyId: string;
	/** The party the extensions move into; the record is adopted there and nowhere else. */
	toPartyId: string;
	/** Extensions of `fromPartyId` neither adopted nor permanently settled in `toPartyId` yet. */
	extensionIds: string[];
}

/** What the node-local store holds for one left party between the export and a complete adoption. */
export interface ExtensionMoveRecord {
	v: typeof RECORD_VERSION;
	targetPartyId: string;
	bundle: ExtensionBundle;
	/** Extension ids an earlier adoption settled, either `moved` or permanently `refused`. */
	settled: string[];
}

const RECORD_VERSION = 1;

/**
 * The extension move records, one node-local key per left party. A read the store refuses throws;
 * it is never read as "no record".
 */
export class ExtensionMoveRecords {
	constructor(private readonly kv: NodeLocalKv) {}

	/** Replaces the left party's record: a newer export is the fuller one. */
	async save(record: ExtensionMoveRecord): Promise<void> {
		await this.kv.set(extensionMoveKvKey(record.bundle.partyId), JSON.stringify(record));
		await this.kv.flush();
	}

	async load(fromPartyId: string): Promise<ExtensionMoveRecord | undefined> {
		const text = await this.kv.get(extensionMoveKvKey(fromPartyId));
		if (text === undefined) return undefined;
		const record = parseRecord(text);
		if (record !== undefined && record.bundle.partyId === fromPartyId) return record;
		// Nothing can adopt it, and the rows are still in the left party's storage — which is why the
		// dissolve reads that party rather than taking a missing record as proof the move finished.
		console.warn(`[cadre-core/edge-node] deleting the extension move record of party ${fromPartyId}: it is not one this kit wrote`);
		await this.remove(fromPartyId).catch((err: unknown) => {
			console.warn(`[cadre-core/edge-node] could not delete the extension move record of party ${fromPartyId}:`, err);
		});
		return undefined;
	}

	async remove(fromPartyId: string): Promise<void> {
		await this.kv.delete(extensionMoveKvKey(fromPartyId));
		await this.kv.flush();
	}
}

/**
 * The record a join writes before the switch, or `undefined` when the left party has no extension
 * to move. Unlike a strand, an extension needs no credential check of its own: the record is
 * adopted by `installExtension`, which refuses without an owner signer, and the join already
 * refuses a machine invitation that would leave strands behind (`StrandsNeedOwnerJoinError`).
 */
export function joinExtensionMoveRecord(bundle: ExtensionBundle, targetPartyId: string): ExtensionMoveRecord | undefined {
	if (bundle.extensions.length + bundle.leftBehind.length === 0) return undefined;
	return { v: RECORD_VERSION, targetPartyId, bundle, settled: [] };
}

/**
 * Read the left party's extensions on a node running for it. Wraps {@link exportExtensionBundle}
 * so a join does not fail over them: an export that throws is logged and read as "nothing to
 * carry", and the dissolve still refuses to delete the left party while it holds an extension the
 * joined party has not installed, which it reads from that party itself. A strand export is NOT
 * treated this way: the strand bundle holds the only copy of secrets the left party's storage is
 * about to lose.
 */
export async function readExtensionsToMove(node: CadreNode): Promise<ExtensionBundle | undefined> {
	try {
		return await exportExtensionBundle(node);
	} catch (err) {
		console.warn(`[cadre-core/edge-node] could not read the extensions of party ${node.partyId}; the join goes on and the dissolve will refuse to delete them:`, err);
		return undefined;
	}
}

/**
 * Adopt `record` on `node`, running in the record's target party, skipping the extensions an
 * earlier attempt settled; then delete the record when nothing failed, or save this attempt's
 * progress. Throws what `adoptExtensionBundle` throws. A failure updating the record is only
 * logged: the record left behind is adopted again, without harm, by the next start.
 */
export async function adoptExtensionMoveRecord(
	node: CadreNode,
	records: ExtensionMoveRecords,
	record: ExtensionMoveRecord,
): Promise<ExtensionMoveReport> {
	const settled = new Set(record.settled);
	const extensions = record.bundle.extensions.filter((entry) => !settled.has(entry.id));
	const report = await adoptExtensionBundle(node, { ...record.bundle, extensions });
	await keepWhatIsLeft(records, record, report);
	return report;
}

async function keepWhatIsLeft(records: ExtensionMoveRecords, record: ExtensionMoveRecord, report: ExtensionMoveReport): Promise<void> {
	const fromPartyId = record.bundle.partyId;
	const nowSettled = report.extensions.filter((outcome) => outcome.state !== 'failed').map((outcome) => outcome.id);
	try {
		// Kept while anything the export could not carry is still listed: the record is what tells the
		// user, and the dissolve's refusal, which of the app's extensions stayed in the party it left.
		if (report.extensions.every((outcome) => outcome.state !== 'failed') && report.leftBehind.length === 0) {
			await records.remove(fromPartyId);
		} else {
			await records.save({ ...record, settled: [...new Set([...record.settled, ...nowSettled])] });
		}
	} catch (err) {
		console.warn(`[cadre-core/edge-node] could not update the extension move record of party ${fromPartyId}; the next start adopts it again:`, err);
	}
}

/**
 * Adopt the record naming the node's party for `fromPartyId`, if there is one. Runs AFTER
 * `adoptMovesInto`, because an extension row keyed by strand id means nothing until the joined
 * party holds the strand. An adoption that throws is logged and reported as deferred, under the
 * same deferral the strand move uses, and its record kept.
 */
export async function adoptExtensionMoveInto(
	node: CadreNode,
	records: ExtensionMoveRecords,
	fromPartyId: string,
): Promise<ExtensionMoveOutcome | undefined> {
	const record = await records.load(fromPartyId);
	if (record?.targetPartyId !== node.partyId) return undefined;
	try {
		const report = await adoptExtensionMoveRecord(node, records, record);
		const settled = report.extensions.every((outcome) => outcome.state !== 'failed');
		return { state: settled ? 'done' : 'partial', report };
	} catch (err) {
		if (!(err instanceof ExtensionMoveNotOwnerError)) {
			console.warn(`[cadre-core/edge-node] moving the extensions of party ${fromPartyId} failed; the next start retries:`, err);
		}
		return deferredOutcome(err);
	}
}

/** The extensions of `record` neither adopted nor permanently refused yet. */
export function pendingExtensionMove(record: ExtensionMoveRecord): PendingExtensionMove {
	const settled = new Set(record.settled);
	return {
		fromPartyId: record.bundle.partyId,
		toPartyId: record.targetPartyId,
		extensionIds: [
			...record.bundle.extensions.map((entry) => entry.id).filter((id) => !settled.has(id)),
			...record.bundle.leftBehind.map((entry) => entry.id),
		],
	};
}

/**
 * Which extensions of the left party are not settled in the party it moved into, so a dissolve can
 * refuse before anything is deleted.
 *
 * The record is the row-level authority, and nothing here re-reads a row: an extension is written
 * into {@link ExtensionMoveRecord.settled} only once every one of its carried rows was written or
 * already held, and the record is deleted only once every extension in it is settled and nothing
 * was left behind. Reading rows instead would mean opening each extension in the running party at
 * the version the LEFT party declared, which an app holding a newer build could then not open at
 * its own.
 *
 * Empty when there is no record, which is not proof the move finished — a record that does not
 * parse is deleted — so the dissolve also compares the left party's own installed list.
 */
export async function unsettledExtensionsOf(records: ExtensionMoveRecords, fromPartyId: string): Promise<string[]> {
	const record = await records.load(fromPartyId);
	return record === undefined ? [] : pendingExtensionMove(record).extensionIds;
}

/** The record in `text`, or `undefined` (logged) when it is not one. */
function parseRecord(text: string): ExtensionMoveRecord | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (err) {
		console.warn('[cadre-core/edge-node] an extension move record is not JSON:', err);
		return undefined;
	}
	return isRecord(raw) ? raw : undefined;
}

/** The record's shape down to the bundle's lists; their entries are cadre-core's export, written by this module. */
function isRecord(value: unknown): value is ExtensionMoveRecord {
	if (!isObject(value) || value.v !== RECORD_VERSION || typeof value.targetPartyId !== 'string') return false;
	if (!Array.isArray(value.settled)) return false;
	const bundle = value.bundle;
	return isObject(bundle)
		&& bundle.v === 1
		&& typeof bundle.partyId === 'string'
		&& Array.isArray(bundle.extensions)
		&& Array.isArray(bundle.leftBehind);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
