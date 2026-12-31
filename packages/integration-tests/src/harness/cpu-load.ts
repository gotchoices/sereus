/**
 * Total CPU use of the machine, every process included. The machine these measurements usually run
 * on is shared with other repositories' ticket runners, which at times use all of it, and a time
 * taken then says nothing about the code. A measurement samples this beside each run so that such
 * a run can be recognized and its times dropped.
 */

import { cpus } from 'node:os';
import { sleep } from './wait-utils.js';

function cpuTicks(): { idle: number; total: number } {
	let idle = 0;
	let total = 0;
	for (const { times } of cpus()) {
		idle += times.idle;
		total += times.user + times.nice + times.sys + times.irq + times.idle;
	}
	return { idle, total };
}

/** Start a reading. The function returned gives the percentage of all cores in use since, rounded. */
export function startCpuLoad(): () => number {
	const before = cpuTicks();
	return () => {
		const after = cpuTicks();
		return Math.round(100 * (1 - (after.idle - before.idle) / (after.total - before.total)));
	};
}

/** Percentage of all cores in use over the next `windowMs`, rounded to a whole number. */
export async function sampleCpuLoad(windowMs = 1_500): Promise<number> {
	const load = startCpuLoad();
	await sleep(windowMs);
	return load();
}
