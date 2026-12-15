import type { Usage } from './processMetrics.js';

type Reader = (pid: number) => Usage | undefined;
let reader: Reader | null | undefined;

// Only load system libraries when a monitored child is sampled. Cache the
// bindings once per runtime. A restricted host can keep using IPC samples.
export function nativeUsage(pid: number): Usage | undefined {
	if (reader === undefined) {
		reader = null;
		if (process.arch !== 'x64' && process.arch !== 'arm64') return;
		if (process.platform === 'darwin') reader = darwin();
		else if (process.platform === 'win32') reader = windows();
	}
	return reader?.(pid);
}

function darwin(): Reader {
	const { dlopen, ptr } = require('bun:ffi') as typeof import('bun:ffi');
	const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
		proc_pidinfo: { args: ['i32', 'i32', 'u64', 'ptr', 'i32'], returns: 'i32' },
		mach_timebase_info: { args: ['ptr'], returns: 'i32' }
	});
	const scale = new Uint32Array(2);
	if (symbols.mach_timebase_info(ptr(scale)) || !scale[0] || !scale[1])
		throw new Error('Unavailable Mach timebase');
	const secondsPerTick = scale[0] / scale[1] / 1e9;
	return (pid) => {
		// Darwin proc_info.h: PROC_PIDTASKINFO, 6 uint64_t and 12 int32_t.
		const info = new BigUint64Array(12);
		if (
			symbols.proc_pidinfo(pid, 4, 0n, ptr(info), info.byteLength) !==
			info.byteLength
		)
			return;
		return {
			rssBytes: Number(info[1]),
			cpuSeconds: Number(info[2]! + info[3]!) * secondsPerTick
		};
	};
}

function windows(): Reader {
	const { dlopen, ptr } = require('bun:ffi') as typeof import('bun:ffi');
	const { symbols } = dlopen('kernel32.dll', {
		OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'ptr' },
		GetProcessTimes: {
			args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'],
			returns: 'i32'
		},
		K32GetProcessMemoryInfo: { args: ['ptr', 'ptr', 'u32'], returns: 'i32' },
		CloseHandle: { args: ['ptr'], returns: 'i32' }
	});
	return (pid) => {
		const handle = symbols.OpenProcess(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
		if (!handle) return;
		try {
			// FILETIME values are in 100 ns units. WorkingSetSize is the
			// second SIZE_T after the two DWORDs in PROCESS_MEMORY_COUNTERS.
			const times = new BigUint64Array(4);
			const memory = new BigUint64Array(9);
			if (
				!symbols.GetProcessTimes(
					handle,
					ptr(times),
					ptr(times, 8),
					ptr(times, 16),
					ptr(times, 24)
				) ||
				!symbols.K32GetProcessMemoryInfo(handle, ptr(memory), memory.byteLength)
			)
				return;
			return {
				rssBytes: Number(memory[2]),
				cpuSeconds: Number(times[2]! + times[3]!) / 1e7
			};
		} finally {
			symbols.CloseHandle(handle);
		}
	};
}
