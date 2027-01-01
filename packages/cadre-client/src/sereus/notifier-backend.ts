/**
 * `NotifierBackend` over the party's `notifier` extension (`@serfab/cadre-notifier`): this device's
 * registration and presence go into the extension's tables, where the party's always-on machines
 * read them and the notifier package on each (`@serfab/cadre-notifier/node`) sends the notices.
 *
 * Presence also goes straight to the cadrons this device is connected to, by message: a phone that
 * leaves the app is suspended before a queued write goes out, and a cadron that has heard it left
 * does not wait for its mark to go stale. A test notice goes through such a cadron too, so it
 * proves the cadron can reach the service.
 *
 * The extension is installed the first time a device registers, by that device: installing is the
 * party's consent and needs an owner key, which a person's phone holds. A device without one can
 * register once an owner device of the party has installed it. Reading (`delivery`) never installs.
 */
import type { CadreNode, ExtensionHandle } from '@serfab/cadre-core';
import { describeThrown } from '@serfab/cadre-core';
import {
	decodeNotifierReply, encodeNotifierMessage, NOTIFIER_EXTENSION, NOTIFIER_EXTENSION_ID, NOTIFIER_PROTOCOL,
	type DoneRow, type Notice, type NotifierRequest, noticeDelivery, noticeTaskPrefix,
} from '@serfab/cadre-notifier';
import type { NotifierBackend } from '../notifier-model.js';
import { cadreFail, cadreOk, CadreFailure, type CadreResult } from '../result.js';
import { callExtension, connectedMachines } from './extension-call.js';

type QueuedStatus = Parameters<Parameters<ExtensionHandle['offline']['onStatus']>[0]>[0];

/** How long a presence message waits for a cadron's answer: short, a phone leaving has seconds. */
const PRESENCE_CALL_MS = 4_000;
/** How long opening the extension may take before a read gives up (it is tried again next time). */
const OPEN_MS = 20_000;
/** How long turning notices on (opening, or installing) may take. */
const INSTALL_MS = 90_000;

/** `work`, or a `CadreFailure('unavailable')` once `ms` have passed. */
function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: unknown;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new CadreFailure('unavailable', 'Your network did not answer in time; try again in a moment.', { reason: 'timeout', retryable: true })), ms);
	});
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** When to ask again the cadrons that did not answer a presence message. */
const PRESENCE_RETRY_MS = [3_000, 10_000, 30_000] as const;
/** How long a test through a cadron waits: the cadron's own request to the service is inside it. */
const TEST_CALL_MS = 20_000;

export interface ExtensionNotifierBackendOptions {
	/** The running node, or null while it is not up. */
	node: () => CadreNode | null;
	/** The app whose notices these are: a registration and its presence are per app. */
	sAppId: string;
	/** What the app wants sent: its name, a fixed content-free line, an `https` link that opens it. */
	notice: Notice;
	log?: { warn(...args: unknown[]): void };
}

/** The backend, and what its owner calls when a machine of the party connects. */
export interface ExtensionNotifierBackend extends NotifierBackend {
	/**
	 * Tell any connected cadron that has not heard it this device's latest presence. A device coming
	 * back to the app reconnects after it says so, so the first message reaches nobody; this is
	 * called again once its machines are connected.
	 */
	resendPresence(): void;
}

export function createExtensionNotifierBackend(opts: ExtensionNotifierBackendOptions): ExtensionNotifierBackend {
	const log = opts.log ?? console;
	let opened: { node: CadreNode; handle: ExtensionHandle } | null = null;
	const refusedListeners = new Set<() => void>();

	/**
	 * A write the queue gives up keeps the party's settings from ever reading saved until it is
	 * acknowledged, and only this backend holds the extension's handle: so each is acknowledged here,
	 * once the model has been told of one that was not a presence mark. One discarded was withdrawn
	 * by an uninstall, and holds nothing up.
	 */
	const followRefusals = ({ offline }: ExtensionHandle): void => {
		const settled = (status: QueuedStatus): void => {
			if (status.kind !== 'failed' || status.reason === 'discarded') return;
			log.warn('[notifier] a write was refused on its way to the party:', status.reason, status.changedTables.join(', '));
			if (!isPresenceMark(status.changedTables)) for (const l of [...refusedListeners]) l();
			offline.acknowledge(status.transactionId);
		};
		offline.onStatus(settled);
		offline.outcomes().forEach(settled); // while no handle was open
	};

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

	/**
	 * The open handle; installs the extension first when `install` and the party has none. Only a
	 * handle that opened is kept: an open still under way is not shared, so a slow one (a party
	 * whose control data is still arriving) cannot hold up a later install, and each wait is
	 * bounded by `OPEN_MS`.
	 */
	const handle = async (install: boolean): Promise<ExtensionHandle> => {
		const node = requireNode();
		if (opened && opened.node === node) return opened.handle;
		const attempt = (async () => {
			try {
				return await node.openExtension(NOTIFIER_EXTENSION);
			} catch (err) {
				if (!install || (err as Error).name !== 'ExtensionNotInstalledError') throw err;
				return await node.installExtension(NOTIFIER_EXTENSION);
			}
		})();
		try {
			const h = await withTimeout(attempt, install ? INSTALL_MS : OPEN_MS);
			if (opened?.handle !== h) followRefusals(h); // two opens at once answer the same handle
			opened = { node, handle: h };
			return h;
		} catch (err) {
			throw explain(err);
		}
	};

	/** Send `request` to every connected cadron (but `skip`); the replies, by peer id (machines without the package refuse). */
	const tellCadrons = async (request: NotifierRequest, timeoutMs: number, skip: ReadonlySet<string> = new Set()) => {
		const node = opts.node();
		if (!node) return [];
		const bytes = encodeNotifierMessage(request);
		return Promise.all(connectedMachines(node).filter((p) => !skip.has(p)).map(async (peerId) => {
			try {
				return { peerId, reply: decodeNotifierReply(await callExtension(node, peerId, NOTIFIER_EXTENSION_ID, NOTIFIER_PROTOCOL, bytes, timeoutMs)) };
			} catch (err) {
				return { peerId, error: describeThrown(err) };
			}
		}));
	};

	/**
	 * The latest presence this device reported, when by its clock (the time its `Seen` row carries,
	 * so a cadron compares visits by one clock), and the cadrons that have heard it.
	 */
	let presence: { present: boolean; at: number; heard: Set<string> } | null = null;
	/**
	 * The one pending retry. Each new telling replaces it (`chain` names the latest), so a burst
	 * of reconnects or presence changes leaves one schedule of at most `PRESENCE_RETRY_MS` asks,
	 * not one per event.
	 */
	let retry: unknown = null;
	let chain = 0;
	/**
	 * Tell the connected cadrons that have not heard it. When one did not answer, or none is
	 * connected yet, ask again after `PRESENCE_RETRY_MS`: a device back in the app speaks while its
	 * node is still resuming, over connections that are gone or not yet made.
	 */
	const tellPresence = (attempt = 0, id = ++chain): void => {
		if (retry !== null) { clearTimeout(retry); retry = null; }
		const current = presence;
		if (!current) return;
		void tellCadrons({ kind: 'presence', sAppId: opts.sAppId, present: current.present, at: current.at }, PRESENCE_CALL_MS, current.heard)
			.then((answers) => {
				// Nobody connected yet (a device resuming is still reconnecting) counts as missed too.
				let missed = answers.length === 0;
				for (const a of answers) {
					if ('reply' in a && a.reply?.ok) current.heard.add(a.peerId);
					else if ('error' in a) missed = true;
				}
				const wait = PRESENCE_RETRY_MS[attempt];
				if (!missed || wait === undefined || id !== chain || presence !== current) return;
				retry = setTimeout(() => { retry = null; tellPresence(attempt + 1, id); }, wait);
			})
			.catch((err: unknown) => log.warn('[notifier] presence not sent:', describeThrown(err)));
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
			try {
				h = await handle(false);
			} catch (err) {
				if (notInstalled(err)) return; // never installed: nothing registered
				throw err;
			}
			await h.database.exec('delete from notifier.Registration where Device = ? and SAppId = ?', [deviceId(requireNode()), opts.sAppId]);
		}),
		async seen(at, present) {
			// The message first: it is what reaches a cadron before a phone is suspended.
			presence = { present, at, heard: new Set() };
			tellPresence();
			let h: ExtensionHandle;
			try {
				h = await handle(false);
			} catch (err) {
				// Not installed: nobody to tell. Anything else: the mark is written next time.
				if (!notInstalled(err)) log.warn('[notifier] presence not recorded:', describeThrown(err));
				return;
			}
			try {
				await h.database.exec(
					'insert or replace into notifier.Seen (Device, SAppId, At, Present) values (?, ?, ?, ?)',
					[deviceId(requireNode()), opts.sAppId, at, present ? 1 : 0],
				);
			} catch (err) {
				log.warn('[notifier] presence not recorded:', describeThrown(err));
			}
		},
		async test(settings, notice) {
			const answers = await tellCadrons({ kind: 'test', settings, notice }, TEST_CALL_MS);
			log.warn('[notifier] test through cadrons:', answers.length
				? answers.map((a) => `${a.peerId.slice(-8)} ${'reply' in a && a.reply ? (a.reply.ok ? 'sent' : a.reply.error.message) : `no (${'error' in a ? a.error : '?'})`}`).join('; ')
				: 'none connected');
			const replies = answers.flatMap((a) => ('reply' in a && a.reply ? [a.reply] : []));
			// No cadron runs the package (or none is connected): the caller sends from this device.
			if (!replies.length) return null;
			return replies.find((r) => r.ok) ?? replies[0]!;
		},
		onChangeRefused(listener) { refusedListeners.add(listener); },
		resendPresence: () => tellPresence(),
		async delivery() {
			try {
				const h = await handle(false);
				let config: string | undefined;
				for await (const row of h.database.eval(
					'select Config from notifier.Registration where Device = ? and SAppId = ?',
					[deviceId(requireNode()), opts.sAppId],
				)) config = String(row.Config);
				if (config === undefined) return { lastSentAt: null, lastFailure: null };
				// Every notice to this address for this app is a task under one key prefix.
				const prefix = noticeTaskPrefix(config, opts.sAppId);
				const rows: DoneRow[] = [];
				for await (const row of h.database.eval(
					'select Key, Machine, At, Outcome, Detail from notifier.TaskDone where substr(Key, 1, ?) = ?',
					[prefix.length, prefix],
				)) rows.push({ ...(row as unknown as DoneRow), At: Number(row.At) });
				return noticeDelivery(rows);
			} catch (err) {
				if (!notInstalled(err)) log.warn('[notifier] delivery not read:', describeThrown(err));
				return { lastSentAt: null, lastFailure: null };
			}
		},
	};

}

/** Every table the write changed is the presence one. A write put back after a restart may name none, and could be either. */
function isPresenceMark(changedTables: readonly string[]): boolean {
	return changedTables.length > 0 && changedTables.every((table) => table === 'notifier.Seen');
}

/** The party has not installed the notifier extension (`explain`'s `not-installed`). */
function notInstalled(err: unknown): boolean {
	return err instanceof CadreFailure && err.cadreError.reason === 'not-installed';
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
