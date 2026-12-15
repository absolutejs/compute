import { nativeUsage } from './nativeUsage.js';
import { readFileSync } from 'node:fs';

// Linux exposes the whole process, including time spent inside blocking FFI.
// Read the kernel's units once. Neither page size nor ticks/s is hard-coded.
let units: { ticks: number; page: number } | null | undefined;
export function procUnits() {
	if (units !== undefined) return units;
	units = null;
	if (process.platform !== 'linux' || !['arm64', 'x64'].includes(process.arch))
		return units;
	try {
		const aux = readFileSync('/proc/self/auxv');
		let page = 0,
			ticks = 0;
		for (let i = 0; i + 16 <= aux.length; i += 16) {
			const tag = aux.readUInt32LE(i);
			if (tag === 6) page = aux.readUInt32LE(i + 8); // AT_PAGESZ
			if (tag === 17) ticks = aux.readUInt32LE(i + 8); // AT_CLKTCK
		}
		if (page && ticks) units = { page, ticks };
	} catch {
		/* Restricted procfs. Use the portable child sample. */
	}
	return units;
}
export type Usage = { rssBytes: number; cpuSeconds: number };
export function liveUsage(pid: number): Usage | undefined {
	const scale = procUnits();
	try {
		if (!scale) {
			const value = nativeUsage(pid);
			if (
				value &&
				Number.isSafeInteger(value.rssBytes) &&
				value.rssBytes > 0 &&
				Number.isFinite(value.cpuSeconds) &&
				value.cpuSeconds >= 0
			)
				return value;
			return;
		}
		const line = readFileSync('/proc/' + pid + '/stat', 'utf8');
		// comm (field 2) can contain whitespace and closing parentheses.
		const fields = line.slice(line.lastIndexOf(')') + 2).split(' ');
		if (Number(fields[1]) !== process.pid || fields[0] === 'Z') return;
		const rssBytes = Number(fields[21]) * scale.page;
		const cpuSeconds = (Number(fields[11]) + Number(fields[12])) / scale.ticks;
		if (
			Number.isSafeInteger(rssBytes) &&
			rssBytes > 0 &&
			Number.isFinite(cpuSeconds) &&
			cpuSeconds >= 0
		)
			return { rssBytes, cpuSeconds };
	} catch {
		/* A process may exit during a scrape. */
	}
}
