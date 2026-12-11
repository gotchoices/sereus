/**
 * `NotifierBackend` over the party's `notifier` extension (`../notifier-extension.ts`): this
 * device's registration and presence go into the extension's tables, where the party's always-on
 * machines read them and the notifier package on each (`../notifier-node/`) sends the notices.
 *
 * The extension is installed the first time a device registers, by that device: installing is the
 * party's consent and needs an owner key, which a person's phone holds. A device without one can
 * register once an owner device of the party has installed it. Reading (`delivery`) never installs.
 */
import type { CadreNode, ExtensionHandle } from '@serfab/cadre-core';
import { describeThrown } from '@serfab/cadre-core';
import type { NotifierBackend } from '../notifier-model.js';
import type { Notice } from '../notifier.js';
import { NOTIFIER_EXTENSION, type SentRow } from '../notifier-extension.js';
import { cadreFail, cadreOk, CadreFailure, type CadreResult } from '../result.js';

export interface ExtensionNotifierBackendOptions {
	/** The running node, or null while it is not up. */
	node: () => CadreNode | null;
	/** The app whose notices these are: a registration and its presence are per app. */
	sAppId: string;
	/** What the app wants sent: its name, a fixed content-free line, an `https` link that opens it. */
	notice: Notice;
	log?: { warn(...args: unknown[]): void };
}

export function createExtensionNotifierBackend(opts: ExtensionNotifierBackendOptions): NotifierBackend {
	const log = opts.log ?? console;
	let opened: { node: CadreNode; handle: Promise<ExtensionHandle> } | null = null;

	const requireNode = (): CadreNode => {
		const node = opts.node();
		if (!node) throw new CadreFailure('unavailable', 'The node is not running yet.');
		return node;
	};
	const deviceId = (node: CadreNode): string => {
		const id = node.peerId?.toString();
		if (!id) throw new CadreFailure('unavailable', 'The node is not running yet.');
		return id;
	};

	/** The open handle; installs the extension first when `install` and the party has none. */
	const handle = async (install: boolean): Promise<ExtensionHandle> => {
		const node = requireNode();
		if (opened && opened.node === node) {
			try { return await opened.handle; } catch { opened = null; }
		}
		const attempt = (async () => {
			try {
				return await node.openExtension(NOTIFIER_EXTENSION);
			} catch (err) {
				if (!install || (err as Error).name !== 'ExtensionNotInstalledError') throw err;
				return await node.installExtension(NOTIFIER_EXTENSION);
			}
		})();
		opened = { node, handle: attempt };
		try {
			return await attempt;
		} catch (err) {
			opened = null;
			throw explain(err);
		}
	};

	const run = async <T>(work: () => Promise<T>): Promise<CadreResult<T>> => {
		try {
			return cadreOk(await work());
		} catch (err) {
			if (err instanceof CadreFailure) return { ok: false, error: err.cadreError };
			return cadreFail('unexpected', describeThrown(err), { cause: err });
		}
	};

	return {
		register: (settings) => run(async () => {
			const h = await handle(true);
			const node = requireNode();
			const notice = opts.notice;
			await h.database.exec(
				`insert or replace into notifier.Registration (Device, SAppId, Provider, Config, Title, Body, Link, At)
				 values (?, ?, ?, ?, ?, ?, ?, ?)`,
				[deviceId(node), opts.sAppId, settings.provider, settings.config, notice.title, notice.text, notice.link, Date.now()],
			);
		}),
		unregister: () => run(async () => {
			let h: ExtensionHandle;
			try { h = await handle(false); } catch { return; } // never installed: nothing registered
			await h.database.exec('delete from notifier.Registration where Device = ? and SAppId = ?', [deviceId(requireNode()), opts.sAppId]);
		}),
		async seen(at, present) {
			let h: ExtensionHandle;
			try { h = await handle(false); } catch { return; } // not installed: nobody to tell
			try {
				await h.database.exec(
					'insert or replace into notifier.Seen (Device, SAppId, At, Present) values (?, ?, ?, ?)',
					[deviceId(requireNode()), opts.sAppId, at, present ? 1 : 0],
				);
			} catch (err) {
				log.warn('[notifier] presence not recorded:', describeThrown(err));
			}
		},
		async delivery() {
			try {
				const h = await handle(false);
				const rows: SentRow[] = [];
				for await (const row of h.database.eval(
					'select Sender, Device, SAppId, At, Ok, Error from notifier.Sent where Device = ? and SAppId = ?',
					[deviceId(requireNode()), opts.sAppId],
				)) rows.push(row as unknown as SentRow);
				const okAt = rows.filter((r) => r.Ok).reduce((m, r) => Math.max(m, Number(r.At)), 0);
				const failed = rows.filter((r) => !r.Ok).sort((a, b) => Number(b.At) - Number(a.At))[0];
				return {
					lastSentAt: okAt || null,
					lastFailure: failed ? { at: Number(failed.At), message: failed.Error ?? 'not sent' } : null,
				};
			} catch {
				return { lastSentAt: null, lastFailure: null };
			}
		},
	};

}

/** An extension refusal in the client's terms. */
function explain(err: unknown): CadreFailure {
	if (err instanceof CadreFailure) return err;
	const name = (err as Error)?.name ?? '';
	const message = describeThrown(err);
	if (name === 'ExtensionInstallRefusedError' || name === 'ExtensionOpenRefusedError') {
		return new CadreFailure('unavailable', 'None of your other machines can be reached right now; notices can be set up once one can.', { reason: 'alone', retryable: true, cause: err });
	}
	if (name === 'ExtensionNotInstalledError') {
		return new CadreFailure('not-supported', 'Notices have not been turned on for your network yet: do it first on a device that holds your owner key.', { reason: 'not-installed', cause: err });
	}
	if (/owner signer|no owner/i.test(message)) {
		return new CadreFailure('not-supported', 'This device holds no owner key, so it cannot turn notices on for your network.', { reason: 'not-an-owner', cause: err });
	}
	return new CadreFailure('unavailable', message, { cause: err });
}
