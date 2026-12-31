/**
 * Reading an app's code rows on a machine: only a row an owner of the party approved, over exactly
 * the texts stored, is run (docs/design/cadre-task.md → "Where the code and its tasks live").
 */
import type { Database, SqlValue } from '@quereus/quereus';
import { ed25519 } from '@noble/curves/ed25519.js';
import { buildExtensionApprovalMessage, describeThrown, type ExtensionDefinition, type SAppConfig } from '@serfab/cadre-core';
import {
	APP_CODE_ACTION,
	APP_CODE_EXTENSION_ID,
	appCodeApprovalFields,
	appCodeProblems,
	type AppCode,
	type AppCodeRow,
	type AppManifest,
} from '@serfab/cadre-task/app-code';

/** One version of an app's code this machine may run. */
export interface HeldCode extends AppCode {
	/** When it was published, by the publishing device. */
	readonly at: number;
}

/** A row that is not run, and why. */
export interface RefusedCode {
	readonly appId: string;
	readonly version: number;
	readonly reason: string;
}

/** Every stored code row, verified: by app, each version it may run. */
export async function readCode(database: Database, partyId: string, ownerKeys: ReadonlySet<string>): Promise<{ held: Map<string, Map<number, HeldCode>>; refused: RefusedCode[] }> {
	const held = new Map<string, Map<number, HeldCode>>();
	const refused: RefusedCode[] = [];
	for await (const raw of database.eval(`select * from ${APP_CODE_EXTENSION_ID}.AppCode`)) {
		const row = codeRow(raw);
		const verdict = verifiedCode(row, partyId, ownerKeys);
		if (typeof verdict === 'string') {
			refused.push({ appId: row.AppId, version: row.Version, reason: verdict });
			continue;
		}
		const versions = held.get(row.AppId) ?? new Map<number, HeldCode>();
		versions.set(row.Version, verdict);
		held.set(row.AppId, versions);
	}
	return { held, refused };
}

/** The code a row holds, or why it is not run. */
export function verifiedCode(row: AppCodeRow, partyId: string, ownerKeys: ReadonlySet<string>): HeldCode | string {
	if (!ownerKeys.has(row.OwnerKey)) {
		return 'its approver is not an owner of this party';
	}
	const message = buildExtensionApprovalMessage(APP_CODE_EXTENSION_ID, APP_CODE_ACTION, partyId, appCodeApprovalFields(row));
	if (!signatureHolds(row.Signature, message, row.OwnerKey)) {
		return 'its owner approval does not match its texts';
	}
	const code = parsedCode(row);
	if (typeof code === 'string') {
		return code;
	}
	const problems = appCodeProblems(code);
	if (code.manifest.appId !== row.AppId) problems.push(`its manifest is app ${code.manifest.appId}'s`);
	return problems.length > 0 ? problems.join('; ') : { ...code, at: row.At };
}

function signatureHolds(signature: string, message: Uint8Array, publicKey: string): boolean {
	try {
		return ed25519.verify(Buffer.from(signature, 'base64url'), message, Buffer.from(publicKey, 'base64url'));
	} catch {
		// A malformed key or signature is a row that does not verify, not a fault of this machine.
		return false;
	}
}

function parsedCode(row: AppCodeRow): AppCode | string {
	try {
		return {
			manifest: JSON.parse(row.Manifest) as AppManifest,
			version: row.Version,
			bundle: row.Bundle,
			...(row.SApp !== null ? { sApp: JSON.parse(row.SApp) as SAppConfig } : {}),
			...(row.Extension !== null ? { extension: JSON.parse(row.Extension) as ExtensionDefinition } : {}),
		};
	} catch (error) {
		return `a text is not JSON: ${describeThrown(error)}`;
	}
}

function codeRow(r: Record<string, SqlValue>): AppCodeRow {
	const text = (v: SqlValue): string => String(v);
	const textOrNull = (v: SqlValue): string | null => (v === null || v === undefined ? null : String(v));
	return {
		AppId: text(r.AppId), Version: Number(r.Version), Manifest: text(r.Manifest), Bundle: text(r.Bundle),
		SApp: textOrNull(r.SApp), Extension: textOrNull(r.Extension), OwnerKey: text(r.OwnerKey), Signature: text(r.Signature), At: Number(r.At),
	};
}
