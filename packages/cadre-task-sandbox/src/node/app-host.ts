/**
 * One machine's run of every sandboxed app's code: it reads the code rows, gives the runner a
 * task type per manifest type of every version held, claims the apps' strands and opens their
 * extensions, and derives tasks from triggers (docs/cadre/app-code.md).
 */
import type { Database } from '@quereus/quereus';
import { describeThrown, type NodeExtensionContext } from '@serfab/cadre-core';
import type { TaskRunner } from '@serfab/cadre-task';
import { startExtensionTaskRunner } from '@serfab/cadre-task/node';
import { APP_CODE_EXTENSION_ID } from '@serfab/cadre-task/app-code';
import type { Sandbox } from '../sandbox.js';
import { localKeyStore } from '../crypto.js';
import { readCode, type HeldCode } from './code-rows.js';
import { appTaskTypes, type AppReach } from './app-types.js';
import { runTriggers, watchedTables } from './triggers.js';
import { appLimits, type AppHostOptions } from './options.js';

/** How often the code rows and the apps' strands are read again with no change heard. */
export const APP_HOST_BACKSTOP_MS = 60_000;
/** Changes within this window share one run. */
const COALESCE_MS = 50;

/** Every version of one app's code this machine holds. */
type AppVersions = ReadonlyMap<number, HeldCode>;

/** One strand's trigger watch, on the database it was armed on. */
interface StrandWatch {
	readonly db: Database;
	readonly unsubscribe: () => void;
}

export class AppHost {
	private apps = new Map<string, AppVersions>();
	/** The versions the runner's types were last built from, to rebuild only on a change. */
	private heldKey = '';
	private readonly reported = new Set<string>();
	private readonly watches = new Map<string, StrandWatch>();
	private readonly refreshing = coalesced(() => this.refresh(), (error) => this.warnOf(error));
	private readonly triggerRuns = new Map<string, () => void>();
	private runner?: TaskRunner;
	private backstop?: ReturnType<typeof setTimeout>;

	constructor(private readonly context: NodeExtensionContext, private readonly options: AppHostOptions, private readonly sandbox: Sandbox) {}

	async start(): Promise<void> {
		this.runner = await startExtensionTaskRunner(this.context, { types: [], ...(this.options.slotMs !== undefined ? { slotMs: this.options.slotMs } : {}) });
		this.watchCodeRows();
		this.context.onStrandActivity((activity) => this.onStrandActivity(activity.strandId));
		this.context.signal.addEventListener('abort', () => this.stop(), { once: true });
		await this.refresh();
		this.armBackstop();
	}

	private stop(): void {
		if (this.backstop !== undefined) clearTimeout(this.backstop);
		for (const watch of this.watches.values()) watch.unsubscribe();
		this.watches.clear();
	}

	/** Reads the code again, and brings the runner, the extensions and the strand claims in line with it. */
	private async refresh(): Promise<void> {
		if (this.context.signal.aborted) return;
		const { held, refused } = await readCode(this.context.database, this.context.partyId, await this.context.ownerKeys());
		for (const r of refused) this.reportOnce(`refused:${r.appId}@${r.version}:${r.reason}`, 'app %s code version %d is not run: %s', r.appId, r.version, r.reason);
		this.apps = held;
		const key = heldKeyOf(held);
		const changed = key !== this.heldKey;
		if (changed) {
			this.heldKey = key;
			await this.runner!.setTypes([...held.values()].flatMap((versions) => [...versions.values()].flatMap((code) => appTaskTypes(code, {
				sandbox: this.sandbox,
				caps: this.options.limits,
				reach: this.reachFor(code.manifest.appId),
				record: (spec) => this.runner!.record(spec),
			}))));
		}
		for (const [appId, versions] of held) {
			const newest = newestOf(versions);
			await this.openExtension(appId, newest);
			await this.claimStrands(appId, newest);
		}
		if (changed) {
			for (const strand of this.context.strands?.list() ?? []) this.wakeTriggers(strand.strandId);
		}
	}

	/** Opens the app's own extension at its newest definition, so every version's code reads one catalog. */
	private async openExtension(appId: string, newest: HeldCode): Promise<void> {
		if (!newest.extension) return;
		if (!this.context.extensions) {
			this.reportOnce(`no-extension-grant:${appId}`, 'app %s code reaches its extension %s, which the operator has not granted this package (extensionAccess)', appId, newest.extension.id);
			return;
		}
		try {
			await this.context.extensions.open(newest.extension);
		} catch (error) {
			this.context.warn('app %s: its extension %s did not open: %s', appId, newest.extension.id, describeThrown(error));
		}
	}

	/** Claims each of the app's storage replicas here with its newest strand schema. */
	private async claimStrands(appId: string, newest: HeldCode): Promise<void> {
		if (!newest.sApp) return;
		const strands = this.context.strands;
		if (!strands) {
			this.reportOnce(`no-strand-grant:${appId}`, 'app %s code reaches its strands, which the operator has not granted this package (strandAccess)', appId);
			return;
		}
		for (const strand of strands.list().filter((s) => s.sAppId === appId && !s.claimed)) {
			try {
				await strands.claim(strand.strandId, newest.sApp);
				this.wakeTriggers(strand.strandId);
			} catch (error) {
				this.reportOnce(`claim:${strand.strandId}:${newest.version}`, 'app %s: strand %s was not claimed with code version %d: %s', appId, strand.strandId, newest.version, describeThrown(error));
			}
		}
	}

	/** What the app's code reaches on this machine. */
	private reachFor(appId: string): AppReach {
		const strands = (): string[] => (this.context.strands?.list() ?? []).filter((s) => s.sAppId === appId && s.claimed).map((s) => s.strandId);
		return {
			strandIds: strands,
			strandDatabase: async (strandId) => {
				if (!strands().includes(strandId)) throw new Error(`strand ${strandId} is not one of app ${appId}'s strands on this machine`);
				return await this.context.strands!.database(strandId);
			},
			extensionDatabase: async () => {
				const versions = this.apps.get(appId);
				const definition = versions ? newestOf(versions).extension : undefined;
				if (!definition || !this.context.extensions) throw new Error(`app ${appId}'s extension is not reachable on this machine`);
				return await this.context.extensions.open(definition);
			},
			keys: localKeyStore(this.context.local, appId),
		};
	}

	/** A strand of a held app that is not claimed yet is claimed now, rather than at the next backstop. */
	private onStrandActivity(strandId: string): void {
		const strand = this.context.strands?.list().find((s) => s.strandId === strandId);
		if (strand && !strand.claimed && this.apps.has(strand.sAppId)) {
			this.refreshing();
			return;
		}
		this.wakeTriggers(strandId);
	}

	/** Runs the triggers of the strand's app on it, once now and once more for changes meanwhile. */
	private wakeTriggers(strandId: string): void {
		let run = this.triggerRuns.get(strandId);
		if (!run) {
			run = coalesced(() => this.runStrandTriggers(strandId), (error) => this.warnOf(error));
			this.triggerRuns.set(strandId, run);
		}
		run();
	}

	private async runStrandTriggers(strandId: string): Promise<void> {
		const strand = this.context.strands?.list().find((s) => s.strandId === strandId);
		const versions = strand ? this.apps.get(strand.sAppId) : undefined;
		if (!strand?.claimed || !versions || this.context.signal.aborted) return;
		const newest = newestOf(versions);
		const tables = watchedTables(newest);
		if (tables.size === 0) return;
		const db = await this.context.strands!.database(strandId);
		this.watchStrand(strandId, db, tables);
		const { specs, problems } = await runTriggers(newest, db, appLimits(this.options.limits, newest.manifest.limits), this.context.signal);
		for (const problem of problems) this.reportOnce(`trigger:${strand.sAppId}:${problem}`, 'app %s: %s', strand.sAppId, problem);
		for (const spec of specs) this.runner!.derive(spec);
	}

	/** Arms the trigger watch on the strand's current database; a rebuilt strand has a new one. */
	private watchStrand(strandId: string, db: Database, tables: ReadonlySet<string>): void {
		const current = this.watches.get(strandId);
		if (current?.db === db) return;
		current?.unsubscribe();
		const watches = [...tables].map((qualified) => {
			const [schema, table] = qualified.includes('.') ? qualified.split('.', 2) as [string, string] : ['main', qualified];
			return { table: { schema, table }, columns: 'all' as const, scope: { kind: 'full' as const } };
		});
		// Returns nothing, so Quereus never waits on a trigger run inside a commit.
		const subscription = db.watch({ watches, nonDeterministicSources: [], unboundParameters: [] }, () => { this.wakeTriggers(strandId); });
		this.watches.set(strandId, { db, unsubscribe: () => subscription.unsubscribe() });
	}

	private watchCodeRows(): void {
		const watches = [{ table: { schema: APP_CODE_EXTENSION_ID, table: 'AppCode' }, columns: 'all' as const, scope: { kind: 'full' as const } }];
		const subscription = this.context.database.watch({ watches, nonDeterministicSources: [], unboundParameters: [] }, () => { this.refreshing(); });
		this.context.signal.addEventListener('abort', () => subscription.unsubscribe(), { once: true });
	}

	private armBackstop(): void {
		this.backstop = setTimeout(() => {
			this.refreshing();
			if (!this.context.signal.aborted) this.armBackstop();
		}, APP_HOST_BACKSTOP_MS);
	}

	private reportOnce(key: string, message: string, ...args: unknown[]): void {
		if (this.reported.has(key)) return;
		this.reported.add(key);
		this.context.warn(message, ...args);
	}

	/** A run that failed: the next change or the backstop runs it again. */
	private warnOf(error: unknown): void {
		this.context.warn('app code: %s', describeThrown(error));
	}
}

/** `work` run at most once at a time, after a short window: calls during a run make one more. */
function coalesced(work: () => Promise<void>, onError: (error: unknown) => void): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = false;
	let again = false;
	const run = (): void => {
		timer = undefined;
		running = true;
		void work()
			.catch(onError)
			.finally(() => {
				running = false;
				if (again) {
					again = false;
					schedule();
				}
			});
	};
	const schedule = (): void => {
		if (running) {
			again = true;
			return;
		}
		if (timer === undefined) timer = setTimeout(run, COALESCE_MS);
	};
	return schedule;
}

function newestOf(versions: AppVersions): HeldCode {
	return [...versions.values()].reduce((a, b) => (b.version > a.version ? b : a));
}

function heldKeyOf(held: ReadonlyMap<string, AppVersions>): string {
	return [...held].map(([appId, versions]) => `${appId}:${[...versions.keys()].sort((a, b) => a - b).join(',')}`).sort().join('|');
}
