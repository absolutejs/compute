import { availableParallelism, freemem } from 'node:os';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export function integer(name: string, value: number, min = 1) {
	if (!Number.isSafeInteger(value) || value < min || value > 2147483647)
		throw new RangeError(name);
	return value;
}

const MiB = 1024 ** 2;
export function resources(
	readText = (file: string) => readFileSync(file, 'utf8'),
	fallbackBytes = freemem()
) {
	const read = (file: string) => {
		try {
			return readText(file).trim();
		} catch {
			return '';
		}
	};
	let cpu = availableParallelism();
	let bytes =
		Number(read('/proc/meminfo').match(/^MemAvailable:\s+(\d+)/m)?.[1]) *
			1024 || fallbackBytes;
	const root = '/sys/fs/cgroup';
	const group = read('/proc/self/cgroup').match(/^0::(.*)$/m)?.[1] ?? '/';
	let path = resolve(root, '.' + group);
	if (group.split('/').includes('..') || !path.startsWith(root + '/'))
		path = root;
	for (; ; path = dirname(path)) {
		const max = Number(read(join(path, 'memory.max')) || 'max');
		const used = Number(read(join(path, 'memory.current')) || 'unknown');
		if (max >= 0 && used >= 0) bytes = Math.min(bytes, Math.max(0, max - used));
		const [quota, period] = read(join(path, 'cpu.max')).split(' ').map(Number);
		if (quota && period)
			cpu = Math.min(cpu, Math.max(1, Math.floor(quota / period)));
		if (path === root) break;
	}
	return { cpu, bytes };
}
export interface Budget {
	/** Maximum across all AbsoluteJS cluster processes. */
	maxWorkers?: number;
	/** Estimated total worker budget in MiB, not a hard memory limit. */
	memoryMiB?: number;
	workerMiB?: number;
	processes?: number;
	reserveMiB?: number;
}
export function capacity(options: Budget, available = resources()) {
	const processes = integer(
		'processes',
		options.processes ?? Number(process.env.ABSOLUTE_CLUSTER_WORKERS ?? 1)
	);
	const cap = integer('maxWorkers', options.maxWorkers ?? 4);
	const worker = integer('workerMiB', options.workerMiB ?? 128);
	const memory = integer('memoryMiB', options.memoryMiB ?? 512);
	const usable = Math.min(
		memory,
		available.bytes / MiB - integer('reserveMiB', options.reserveMiB ?? 256, 0)
	);
	return Math.max(
		0,
		Math.floor(
			Math.min(cap, available.cpu, Math.floor(usable / worker)) / processes
		)
	);
}
