import {
	closeSync,
	constants,
	mkdtempSync,
	openSync,
	readFileSync,
	rmdirSync,
	statfsSync,
	writeFileSync
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { integer } from './budget.js';

/** One private Linux cgroup v2 per pool, shared by all its child processes. */
export interface ProcessLimits {
	/** Existing delegated directory with the requested controllers enabled. */
	parent: string;
	/** Resident and charged memory limit in MiB. Swap is disabled. */
	memoryMiB?: number;
	/** CPU bandwidth, 100 per core. */
	cpuPercent?: number;
	/** Kernel task limit including runtime threads and descendants. */
	maxTasks?: number;
}
function count(text: string, field: string) {
	const line = text.split('\n').find((row) => row.startsWith(field + ' '));
	const value = Number(line?.split(' ')[1]);
	return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
const CGROUP2_SUPER_MAGIC = 0x63677270;
export function createWorkerGroup(
	limits: ProcessLimits,
	isolation?: 'thread' | 'process'
) {
	if (isolation !== 'process')
		throw new TypeError("processLimits requires isolation: 'process'");
	if (process.platform !== 'linux')
		throw new Error('processLimits requires Linux cgroup v2');
	if (
		!limits ||
		typeof limits.parent !== 'string' ||
		!isAbsolute(limits.parent)
	)
		throw new TypeError(
			'processLimits.parent must be an absolute delegated cgroup path'
		);
	for (const key of Object.keys(limits)) {
		if (!['parent', 'cpuPercent', 'memoryMiB', 'maxTasks'].includes(key))
			throw new TypeError('Unknown process limit: ' + key);
	}
	const controls = new Map<string, string>();
	if (limits.cpuPercent !== undefined)
		controls.set(
			'cpu.max',
			integer('cpuPercent', limits.cpuPercent) * 1000 + ' 100000'
		);
	if (limits.memoryMiB !== undefined) {
		controls.set(
			'memory.max',
			String(integer('memoryMiB', limits.memoryMiB) * 1048576)
		);
		controls.set('memory.swap.max', '0');
	}
	if (limits.maxTasks !== undefined)
		controls.set('pids.max', String(integer('maxTasks', limits.maxTasks)));
	if (!controls.size)
		throw new TypeError(
			'Specify memoryMiB, cpuPercent or maxTasks in processLimits'
		);
	if (statfsSync(limits.parent).type !== CGROUP2_SUPER_MAGIC)
		throw new TypeError('processLimits.parent must be on cgroup v2');
	// Never change the parent or adopt an existing group. Keep the opened
	// directory pinned across restarts so a reused path cannot change the target.
	const path = mkdtempSync(join(limits.parent, 'absolute-compute-'));
	let fd: number | undefined;
	try {
		fd = openSync(
			path,
			constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY
		);
		const dir = '/proc/self/fd/' + fd;
		const read = (file: string) => readFileSync(join(dir, file), 'utf8').trim();
		for (const [file, value] of controls) {
			writeFileSync(join(dir, file), value, { flag: 'r+' });
			if (read(file) !== value) throw new Error('Could not verify ' + file);
		}
		const groupFd = fd;

		function optional(file: string) {
			try {
				return read(file);
			} catch {
				return '';
			}
		}
		function gauge(file: string) {
			const text = optional(file);
			return /^\d+$/.test(text) ? Number(text) : undefined;
		}
		function snapshot() {
			return {
				memoryBytes: gauge('memory.current'),
				tasks: gauge('pids.current'),
				oomKills: count(optional('memory.events'), 'oom_kill'),
				throttledPeriods: count(optional('cpu.stat'), 'nr_throttled'),
				taskRejections: count(optional('pids.events'), 'max')
			};
		}
		let final: ReturnType<typeof snapshot> | undefined;
		// Each worker gets a separate leaf under the aggregate budget. Killing
		// the whole pool on a timeout would also kill unrelated active calls.
		const leaves = new Set<Promise<void>>();
		let failure: Error | undefined;
		return {
			stats: () => (final ? { ...final } : snapshot()),
			worker() {
				if (failure) throw failure;
				const path = mkdtempSync(join(dir, 'worker-'));
				let leaf: number;
				try {
					leaf = openSync(
						path,
						constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY
					);
				} catch (error) {
					rmdirSync(path);
					throw error;
				}
				const pinned = '/proc/self/fd/' + leaf;
				const readLeaf = (name: string) =>
					readFileSync(join(pinned, name), 'utf8');
				async function cleanup() {
					try {
						if (count(readLeaf('cgroup.events'), 'populated') !== 0) {
							writeFileSync(join(pinned, 'cgroup.kill'), '1', { flag: 'w' });
							const until = performance.now() + 2000;
							while (count(readLeaf('cgroup.events'), 'populated') !== 0) {
								if (performance.now() >= until)
									throw new Error('Worker descendants failed to exit');
								await Bun.sleep(5);
							}
						}
						rmdirSync(path);
					} finally {
						closeSync(leaf);
					}
				}
				let resolve!: () => void;
				const done = new Promise<void>((r) => {
					resolve = r;
				});
				leaves.add(done);
				let released = false;
				return {
					fd: leaf,
					verify(pid: number) {
						if (
							!readLeaf('cgroup.procs').trim().split('\n').includes(String(pid))
						)
							throw new Error('Worker failed to join its resource group');
					},
					release() {
						if (!released) {
							released = true;
							void cleanup()
								.catch((error) => {
									failure = error;
								})
								.finally(() => {
									leaves.delete(done);
									resolve();
								});
						}
						return done;
					}
				};
			},
			async close() {
				await Promise.all(leaves);
				final = snapshot();
				closeSync(groupFd);
				if (failure) throw failure;
				rmdirSync(path);
			}
		};
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		rmdirSync(path);
		throw error;
	}
}
