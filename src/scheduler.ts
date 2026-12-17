import { createWorkerGroup, type ProcessLimits } from './processLimits.js';
import type { EventEmitter } from 'node:events';
import { ProcessWorker } from './processWorker.js';
import { Worker } from 'node:worker_threads';
import { integer } from './budget.js';

export class ComputeError extends Error {
	constructor(
		public readonly code:
			| 'CLOSED'
			| 'OVERLOADED'
			| 'TIMEOUT'
			| 'NO_CAPACITY'
			| 'EXIT'
			| 'STARTUP'
	) {
		super('Compute pool: ' + code);
		this.name = 'ComputeError';
	}
}
export interface RunOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	transfer?: ArrayBuffer[];
	affinity?: number;
	background?: boolean;
}
type Settings = {
	entry: URL;
	isolation?: 'thread' | 'process';
	monitorProcesses?: boolean;
	sharedMemory?: boolean;
	processLimits?: ProcessLimits;
	limit: number;
	reserveForeground?: number | 'auto';
	idleMs: number;
	maxPending: number;
	timeoutMs?: number;
	waitForReady?: boolean;
	/** Default 30 seconds for a ready handshake. */
	startupMs?: number;
	/** For producers that retain exclusive ownership until dispatch. */
	deferClone?: boolean;
	unrefIdle?: boolean;
};
export type ScheduleTiming = { queueMs?: number };
type Completion<R> = { reply: R; worker: number; busyMs: number };
type Job<R> = {
	id: number;
	request: object;
	transfer: ArrayBuffer[];
	affinity?: number;
	background?: boolean;
	started: number;
	timing?: ScheduleTiming;
	queuedAt: number;
	finish: (result: Completion<R> | { error: unknown }) => void;
};
type Slot<R> = {
	worker: Worker | ProcessWorker;
	index: number;
	ready: boolean;
	background?: boolean;
	job?: Job<R>;
	retiring?: boolean;
	recycleAfterJob?: boolean;
	idle?: ReturnType<typeof setTimeout>;
};

type ProcessRecord = {
	starts: number;
	unexpectedExits: number;
	restarts: number;
	replace: boolean;
};
function processState<R>(slot?: Slot<R>) {
	if (!slot) return 'stopped';
	if (slot.retiring) return 'retiring';
	if (!slot.ready) return 'starting';
	if (!slot.job) return 'idle';
	return slot.background ? 'background' : 'foreground';
}

/** Worker protocol: requests and replies share a numeric id. Entries that
 * initialize asynchronously can send {type:'ready'} before receiving work. */
export function createScheduler<Q extends object, R extends { id: number }>(
	options: Settings
) {
	const limit = integer('limit', options.limit, 0);
	const reserve =
		options.reserveForeground === 'auto'
			? Number(limit > 1)
			: integer('reserveForeground', options.reserveForeground ?? 0, 0);
	const backgroundLimit = Math.max(0, limit - reserve);
	const idle = integer('idleMs', options.idleMs, 0);
	const maxPending = integer('maxPending', options.maxPending, 0);
	const startupMs = integer('startupMs', options.startupMs ?? 30000);
	const isolation = options.isolation;
	const group =
		options.processLimits === undefined
			? undefined
			: createWorkerGroup(options.processLimits, isolation);
	let foregroundBusyMs = 0;
	let backgroundBusyMs = 0;
	const slots = new Map<number, Slot<R>>();
	// Keep one record per slot ever occupied, bounded by the pool limit.
	const records =
		options.monitorProcesses && isolation === 'process'
			? new Map<number, ProcessRecord>()
			: undefined;
	function processStats() {
		return (
			records &&
			Array.from(records, ([slot, record]) => {
				const current = slots.get(slot);
				return {
					slot,
					starts: record.starts,
					unexpectedExits: record.unexpectedExits,
					restarts: record.restarts,
					state: processState(current),
					...(options.sharedMemory && current?.worker instanceof ProcessWorker
						? { sharedMemory: current.worker.sharedStats() }
						: {}),
					usage:
						current?.worker instanceof ProcessWorker
							? current.worker.usage()
							: undefined
				} as const;
			})
		);
	}
	const pending: Job<R>[] = [];
	let sequence = 0;
	let closed = false;
	let resolveClose: () => void;
	const stopped = new Promise<void>((resolve) => {
		resolveClose = resolve;
	});
	const cleaned = group ? stopped.then(() => group.close()) : stopped;
	const stats = () => ({
		limit,
		workers: slots.size,
		active: [...slots.values()].filter((s) => s.job).length,
		pending: pending.length,
		closed
	});

	// Collect only on demand. Retiring workers still consume a physical slot.
	function capacityStats() {
		const current = stats();
		const now = performance.now();
		let foregroundMs = foregroundBusyMs,
			backgroundMs = backgroundBusyMs;
		let backgroundActive = 0,
			retiring = 0;
		for (const slot of slots.values()) {
			if (slot.retiring) retiring++;
			if (slot.job?.background) backgroundActive++;
			if (slot.job?.timing) {
				const elapsed = now - slot.job.started;
				if (slot.job.background) backgroundMs += elapsed;
				else foregroundMs += elapsed;
			}
		}
		let backgroundPending = 0;
		for (const job of pending) if (job.background) backgroundPending++;
		return {
			...current,
			foregroundBusySeconds: foregroundMs / 1000,
			backgroundBusySeconds: backgroundMs / 1000,
			retiring,
			backgroundLimit,
			maxPending,
			backgroundActive,
			backgroundPending,
			reservationBlocked:
				backgroundPending > 0 &&
				backgroundFull() &&
				current.active + retiring < limit
		};
	}
	function retire(s: Slot<R>) {
		if (s.retiring) return;
		s.retiring = true;
		clearTimeout(s.idle);
		s.worker.ref();
		void s.worker.terminate();
	}
	function release(s: Slot<R>, result?: Completion<R> | { error: unknown }) {
		const job = s.job;
		s.job = undefined;
		if (!s.retiring) s.background = false;
		if (result) job?.finish(result);
		if (s.recycleAfterJob) retire(s);
		if (!s.retiring) {
			s.idle = setTimeout(() => retire(s), idle);
			if (options.unrefIdle) {
				s.worker.unref();
				s.idle.unref();
			}
		}
	}
	function spawn() {
		let index = 0;
		while (slots.has(index)) index++;
		const worker =
			isolation === 'process'
				? new ProcessWorker(
						options.entry,
						!!records,
						group,
						options.sharedMemory
					)
				: new Worker(options.entry);
		const events: Pick<EventEmitter, 'on' | 'once'> = worker;
		const s: Slot<R> = { worker, index, ready: !options.waitForReady };
		slots.set(index, s);
		if (records) {
			const record = records.get(index) ?? {
				starts: 0,
				unexpectedExits: 0,
				restarts: 0,
				replace: false
			};
			record.starts++;
			if (record.replace) record.restarts++;
			record.replace = false;
			records.set(index, record);
		}
		if (!s.ready) s.idle = setTimeout(() => retire(s), startupMs);
		events.on('message', (r: R | { type: 'ready' }) => {
			if (!('id' in r)) {
				if (r.type === 'ready' && !s.ready && !s.retiring) {
					clearTimeout(s.idle);
					s.ready = true;
					release(s);
					pump();
				}
				return;
			}
			if (!s.job || s.job.id !== r.id) return;
			release(s, {
				reply: r,
				worker: index,
				busyMs: performance.now() - s.job.started
			});
			pump();
		});
		const fail = (error: unknown) => {
			retire(s);
			release(s, { error });
		};
		events.on('error', fail);
		events.on('messageerror', fail);
		events.once('exit', () => {
			const record = records?.get(index);
			if (record && !s.retiring) {
				record.unexpectedExits++;
				record.replace = true;
			}
			s.retiring = true;
			clearTimeout(s.idle);
			slots.delete(index);
			release(s, { error: new ComputeError('EXIT') });
			if (closed && !slots.size) resolveClose();
			// Never loop spawning a broken entry. Only unstarted work may be retried.
			if (
				!s.ready &&
				![...slots.values()].some((other) => other.ready && !other.retiring)
			)
				for (const j of pending.splice(0))
					j.finish({ error: new ComputeError('STARTUP') });
			pump();
		});
		return s;
	}
	// A cancelled thread still occupies its slot until the exit event.
	function backgroundFull() {
		if (!reserve) return false;
		let busy = 0;
		for (const slot of slots.values()) if (slot.background) busy++;
		return busy >= backgroundLimit;
	}
	function pump() {
		while (!closed && pending.length) {
			const blocked = backgroundFull();
			const first = blocked ? pending.findIndex((j) => !j.background) : 0;
			if (first < 0) return;
			let s = [...slots.values()].find((s) => s.ready && !s.job && !s.retiring);
			if (!s) {
				const starting = [...slots.values()].filter(
					(s) => !s.ready && !s.retiring
				).length;
				if (slots.size >= limit || starting >= pending.length) return;
				try {
					s = spawn();
				} catch (error) {
					pending.splice(first, 1)[0]!.finish({
						error: options.waitForReady ? new ComputeError('STARTUP') : error
					});
					continue;
				}
				if (!s.ready) continue;
			}
			const preferred = pending.findIndex(
				(j) => j.affinity === s.index && (!blocked || !j.background)
			);
			const job = pending.splice(preferred < 0 ? first : preferred, 1)[0]!;
			try {
				clearTimeout(s.idle);
				if (options.unrefIdle) s.worker.ref();
				s.job = job;
				s.background = job.background;
				job.started = performance.now();
				if (job.timing) job.timing.queueMs = job.started - job.queuedAt;
				s.worker.postMessage({ ...job.request, id: job.id }, job.transfer);
				job.request = {};
				job.transfer = [];
			} catch (error) {
				release(s, { error });
			}
		}
	}
	async function submit(
		request: Q,
		opts: RunOptions = {},
		timing?: ScheduleTiming
	): Promise<Completion<R>> {
		if (closed) throw new ComputeError('CLOSED');
		opts.signal?.throwIfAborted();
		const background = opts.background === true;
		if (!limit || (background && !backgroundLimit))
			throw new ComputeError('NO_CAPACITY');
		const available =
			(!background || !backgroundFull()) &&
			(slots.size < limit ||
				[...slots.values()].some((s) => s.ready && !s.retiring && !s.job));
		if (!available && pending.length >= maxPending)
			throw new ComputeError('OVERLOADED');
		const ms = opts.timeoutMs ?? options.timeoutMs;
		if (ms !== undefined) integer('timeoutMs', ms);
		const transfer = opts.transfer ?? [];
		if (isolation === 'process' && transfer.length)
			throw new TypeError(
				'Process pools copy buffers and do not support transfer lists'
			);
		const payload =
			(available && !options.waitForReady) ||
			(options.deferClone && !transfer.length)
				? { request, transfer }
				: structuredClone({ request, transfer }, { transfer });
		return new Promise((resolve, reject) => {
			const job: Job<R> = {
				id: ++sequence,
				affinity: opts.affinity,
				background,
				started: 0,
				timing,
				queuedAt: performance.now(),
				...payload,
				finish(result) {
					if (timing) {
						if (timing.queueMs === undefined)
							timing.queueMs = performance.now() - job.queuedAt;
						else {
							const occupied = performance.now() - job.started;
							if (background) backgroundBusyMs += occupied;
							else foregroundBusyMs += occupied;
						}
					}
					clearTimeout(timer);
					opts.signal?.removeEventListener('abort', abort);
					if ('error' in result) reject(result.error);
					else resolve(result);
				}
			};
			function cancel(error: unknown) {
				const index = pending.indexOf(job);
				if (index >= 0) pending.splice(index, 1);
				const slot = [...slots.values()].find((s) => s.job === job);
				if (slot) {
					retire(slot);
					slot.job = undefined;
				}
				job.finish({ error });
			}
			const abort = () => cancel(opts.signal?.reason);
			const timer =
				ms === undefined
					? undefined
					: setTimeout(() => cancel(new ComputeError('TIMEOUT')), ms);
			opts.signal?.addEventListener('abort', abort, { once: true });
			pending.push(job);
			pump();
		});
	}
	function close() {
		closed = true;
		const error = new ComputeError('CLOSED');
		for (const j of pending.splice(0)) j.finish({ error });
		for (const s of slots.values()) {
			retire(s);
			release(s, { error });
		}
		if (!slots.size) resolveClose();
		return cleaned;
	}
	// Preserve in-flight jobs and the pending FIFO. The exit listener frees
	// capacity before a replacement can start, including during rapid edits.
	function recycle() {
		for (const slot of slots.values()) {
			if (slot.job) slot.recycleAfterJob = true;
			else if (slot.ready) retire(slot);
		}
	}
	return {
		submit,
		stats,
		diagnostics() {
			const {
				limit,
				workers,
				active,
				pending: waiting,
				closed,
				retiring,
				reservationBlocked,
				backgroundPending,
				backgroundLimit
			} = capacityStats();
			const now = performance.now();
			let ready = 0,
				oldestActiveMs = 0;
			for (const slot of slots.values()) {
				if (slot.ready && !slot.retiring) ready++;
				if (slot.job)
					oldestActiveMs = Math.max(
						oldestActiveMs,
						Math.floor(now - slot.job.started)
					);
			}
			return {
				capacity: limit,
				workers,
				active,
				pending: waiting,
				closed,
				retiring,
				ready,
				reservationBlocked,
				backgroundPending,
				backgroundLimit,
				oldestActiveMs,
				oldestPendingMs: pending[0] ? Math.floor(now - pending[0].queuedAt) : 0
			};
		},
		capacityStats,
		processStats,
		processGroupStats: group?.stats,
		close,
		recycle
	};
}
