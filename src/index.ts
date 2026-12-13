import { Worker } from 'node:worker_threads';
import { capacity, integer, type Budget } from './budget.js';
export { capacity } from './budget.js';

export function defineTask<I, O>(url: string, execute: (input: I) => O) {
	if (!url.startsWith('file:')) throw new TypeError('Expected import.meta.url');
	return { url, execute } as const;
}
export interface PoolOptions extends Budget {
	maxPending?: number;
	idleMs?: number;
	timeoutMs?: number;
}
export interface RunOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	transfer?: ArrayBuffer[];
}
export class ComputeError extends Error {
	constructor(
		public readonly code:
			| 'CLOSED'
			| 'OVERLOADED'
			| 'TIMEOUT'
			| 'NO_CAPACITY'
			| 'EXIT'
	) {
		super('Compute pool: ' + code);
		this.name = 'ComputeError';
	}
}
type Job = {
	id: number;
	url: string;
	input: unknown;
	transfer: ArrayBuffer[];
	finish: (result: { value: unknown } | { error: unknown }) => void;
};
type Slot = {
	worker: Worker;
	job?: Job;
	retiring?: boolean;
	idle?: ReturnType<typeof setTimeout>;
};
const entry = new URL(
	import.meta.url.endsWith('.ts') ? './thread.ts' : './thread.js',
	import.meta.url
);

export function createPool(options: PoolOptions = {}) {
	const limit = capacity(options);
	const maxPending = integer('maxPending', options.maxPending ?? 32, 0);
	const idle = integer('idleMs', options.idleMs ?? 10000);
	const timeout = integer('timeoutMs', options.timeoutMs ?? 30000);
	const slots = new Set<Slot>();
	const pending: Job[] = [];
	let sequence = 0;
	let closed = false;
	let resolveClose: () => void;
	const stopped = new Promise<void>((resolve) => {
		resolveClose = resolve;
	});
	const stats = () => ({
		limit,
		workers: slots.size,
		active: [...slots].filter((s) => s.job).length,
		pending: pending.length,
		closed
	});

	function retire(s: Slot) {
		if (s.retiring) return;
		s.retiring = true;
		clearTimeout(s.idle);
		void s.worker.terminate();
	}
	function release(s: Slot, result: Parameters<Job['finish']>[0]) {
		const job = s.job;
		s.job = undefined;
		job?.finish(result);
		if (!s.retiring) {
			s.idle = setTimeout(() => retire(s), idle);
		}
	}
	function spawn() {
		const worker = new Worker(entry);
		const s: Slot = { worker };
		slots.add(s);
		worker.on('message', (r) => {
			if (!s.job || s.job.id !== r.id) return;
			release(
				s,
				r.ok
					? { value: r.value }
					: {
							error: Object.assign(new Error(r.message), {
								name: r.name,
								stack: r.stack
							})
						}
			);
			pump();
		});
		const fail = (error: unknown) => {
			retire(s);
			release(s, { error });
		};
		worker.on('error', fail);
		worker.on('messageerror', fail);
		worker.once('exit', () => {
			s.retiring = true;
			clearTimeout(s.idle);
			slots.delete(s);
			release(s, { error: new ComputeError('EXIT') });
			if (closed && !slots.size) resolveClose();
			pump();
		});
		return s;
	}
	function pump() {
		while (!closed && pending.length) {
			let s = [...slots].find((s) => !s.job && !s.retiring);
			if (!s && slots.size >= limit) return;
			const job = pending.shift()!;
			try {
				s ??= spawn();
				clearTimeout(s.idle);
				s.job = job;
				s.worker.postMessage(
					{ id: job.id, url: job.url, input: job.input },
					job.transfer
				);
				job.input = undefined;
				job.transfer = [];
			} catch (error) {
				if (s) release(s, { error });
				else job.finish({ error });
			}
		}
	}
	async function run<I, O>(
		task: ReturnType<typeof defineTask<I, O>>,
		input: NoInfer<I>,
		opts: RunOptions = {}
	): Promise<Awaited<O>> {
		if (closed) throw new ComputeError('CLOSED');
		opts.signal?.throwIfAborted();
		if (!limit) throw new ComputeError('NO_CAPACITY');
		const available =
			slots.size < limit || [...slots].some((s) => !s.retiring && !s.job);
		if (!available && pending.length >= maxPending)
			throw new ComputeError('OVERLOADED');
		const ms = integer('timeoutMs', opts.timeoutMs ?? timeout);
		// Snapshot queued data now, including ownership of transferable buffers.
		const payload = available
			? { input, transfer: opts.transfer ?? [] }
			: structuredClone(
					{ input, transfer: opts.transfer ?? [] },
					{ transfer: opts.transfer ?? [] }
				);
		return new Promise<Awaited<O>>((resolve, reject) => {
			const job: Job = {
				id: ++sequence,
				url: task.url,
				...payload,
				finish(result) {
					clearTimeout(timer);
					opts.signal?.removeEventListener('abort', abort);
					if ('error' in result) reject(result.error);
					else resolve(result.value as Awaited<O>);
				}
			};
			function cancel(error: unknown) {
				const index = pending.indexOf(job);
				if (index >= 0) pending.splice(index, 1);
				const slot = [...slots].find((s) => s.job === job);
				if (slot) {
					retire(slot);
					slot.job = undefined;
				}
				job.finish({ error });
			}
			const abort = () => cancel(opts.signal?.reason);
			const timer = setTimeout(() => cancel(new ComputeError('TIMEOUT')), ms);
			opts.signal?.addEventListener('abort', abort, { once: true });
			pending.push(job);
			pump();
		});
	}
	function close() {
		closed = true;
		const error = new ComputeError('CLOSED');
		for (const j of pending.splice(0)) j.finish({ error });
		for (const s of slots) {
			retire(s);
			release(s, { error });
		}
		if (!slots.size) resolveClose();
		return stopped;
	}
	return { run, stats, close };
}
export type ComputePool = ReturnType<typeof createPool>;
