import { deserialize } from 'bun:jsc';
import { recordComputeProblem, recordComputeSuccess } from './healthLog.js';
import { binaryBudget, checkBytes, MiB } from './binary.js';
import { byteStream } from './stream.js';
import { registerDevPool } from './devNative.js';
import {
	createScheduler,
	ComputeError,
	type ScheduleTiming,
	type RunOptions as ScheduleOptions
} from './scheduler.js';
import type { ProcessLimits } from './processLimits.js';
export type { ProcessLimits } from './processLimits.js';
import { createMeasurements } from './metrics.js';
export { ComputeError } from './scheduler.js';
import { capacity, integer, type Budget } from './budget.js';
export { capacity } from './budget.js';

export function defineTask<I, O>(url: string, execute: (input: I) => O) {
	if (!url.startsWith('file:')) throw new TypeError('Expected import.meta.url');
	// Absolute's HMR implementation URL is private to the server loader.
	// A fresh worker imports the original file from disk.
	return { url: url.replace(/\?absolute-hot=\d+$/, ''), execute } as const;
}
export interface RunOptions extends ScheduleOptions {
	/** Opt into bounded Uint8Array to Uint8Array process calls. */
	binaryMiB?: number;
	/** Optional static label for telemetry. Never pass request data here. */
	taskName?: string;
}
/* What each ending says about the pool, for `compute_pools`. A handler
 * throwing is the app's code; a caller cancelling or the pool closing is
 * neither. */
const POOL_KIND: Partial<
	Record<TaskTiming['outcome'], 'busy' | 'configuration' | 'down' | 'timeout'>
> = {
	EXIT: 'down',
	NO_CAPACITY: 'busy',
	OVERLOADED: 'busy',
	STARTUP: 'configuration',
	TIMEOUT: 'timeout'
};
const recordOutcome = (pool: string, outcome: TaskTiming['outcome']) => {
	if (outcome === 'aborted' || outcome === 'CLOSED') return;
	const kind = POOL_KIND[outcome];
	if (kind) recordComputeProblem('tasks', pool, kind);
	else recordComputeSuccess('tasks', pool);
};

export interface TaskTiming {
	readonly taskName?: string;
	readonly outcome: 'completed' | 'failed' | 'aborted' | ComputeError['code'];
	readonly totalMs: number;
	readonly background: boolean;
	/** Time in the scheduler queue, absent for admission failures. */
	readonly queueMs?: number;
	/** Handler wall time, absent without a handler reply. */
	readonly executionMs?: number;
	/** Only available when the worker replied. Includes transport and startup. */
	readonly busyMs?: number;
}
// The worker entry and a bundled task may resolve different package copies.
export function processOnly<I, O>(handler: (input: I) => O) {
	return (input: I): O => {
		if (
			Reflect.get(globalThis, Symbol.for('absolutejs.compute.child')) !==
			process.pid
		)
			throw new Error(
				"This task requires createPool({ isolation: 'process' })"
			);
		return handler(input);
	};
}
export interface PoolOptions extends Budget {
	/** Cap serialized structured replies before transport. Default 4 MiB, maximum 64 MiB. */
	maxReplyBytes?: number;
	/** Hide error text and stacks for sensitive tasks. */
	sanitizeErrors?: boolean;
	/** Ceiling for binaryMiB overrides and default for direct Uint8Array inputs. */
	binaryMiB?: number;
	/** Maximum total binary input MiB held by active and queued jobs. Defaults to 64. */
	bufferedMiB?: number;
	/** Try anonymous Linux shared memory for bounded byte calls above 1 MiB. */
	sharedMemory?: boolean;
	/** Run handlers in reusable Bun child processes. Defaults to worker threads. */
	isolation?: 'thread' | 'process';
	/** Hard limits shared by this pool's children. Requires Linux cgroup v2. */
	processLimits?: ProcessLimits;
	/** Static label for `@absolutejs/compute/health`. Default "pool". Never pass request data here. */
	name?: string;
	/** Collect bounded outcomes, timings and process worker samples. */
	metrics?: boolean;
	/** Best effort. Observers receive no inputs, outputs, module paths or errors. */
	onTiming?: (timing: TaskTiming) => void | Promise<void>;

	/** Per-process slots kept free of background work. Auto reserves one when possible. */
	reserveForeground?: number | 'auto';
	maxPending?: number;
	idleMs?: number;
	timeoutMs?: number;
}
type Reply = { id: number; executionMs?: number } & (
	| { ok: true; value: unknown }
	| { ok: false; message: string; name: string; stack?: string }
);
const entry = new URL(
	import.meta.url.endsWith('.ts') ? './thread.ts' : './thread.js',
	import.meta.url
);

export function createPool(options: PoolOptions = {}) {
	if (
		options.isolation !== undefined &&
		options.isolation !== 'thread' &&
		options.isolation !== 'process'
	)
		throw new TypeError('Expected thread or process isolation');
	if (options.sharedMemory && options.isolation !== 'process')
		throw new TypeError('sharedMemory requires process isolation');
	const processPool = options.isolation === 'process';
	const maxReplyBytes = integer(
		'maxReplyBytes',
		options.maxReplyBytes ?? 4 * MiB
	);
	const sanitizeErrors = options.sanitizeErrors ?? false;
	if (typeof sanitizeErrors !== 'boolean')
		throw new TypeError('sanitizeErrors');
	if (maxReplyBytes > 64 * MiB)
		throw new RangeError('maxReplyBytes cannot exceed 64 MiB');
	const ceiling = options.binaryMiB;
	if (ceiling !== undefined) binaryBudget(ceiling);
	if (
		!processPool &&
		(ceiling !== undefined || options.bufferedMiB !== undefined)
	)
		throw new TypeError('Binary transport requires process isolation');
	const buffered = integer('bufferedMiB', options.bufferedMiB ?? 64) * MiB;
	let reserved = 0;
	const shutdown = new AbortController();
	const limit = capacity(options);
	const maxPending = integer('maxPending', options.maxPending ?? 32, 0);
	const idle = integer('idleMs', options.idleMs ?? 10000);
	const timeout = integer('timeoutMs', options.timeoutMs ?? 30000);

	// The dev runtime installs this set before importing the app. A global
	// symbol also works when an app and the CLI resolve different copies.
	const hooks: unknown = Reflect.get(
		globalThis,
		Symbol.for('absolutejs.compute.reload')
	);
	// A distinct URL object identifies this pool across worker replacements.
	const devEntry =
		hooks instanceof Set && options.isolation === 'process'
			? new URL(entry)
			: undefined;
	const scheduler = createScheduler<
		{
			url: string;
			input: unknown;
			measure?: boolean;
			binaryMiB?: number;
			maxReplyBytes: number;
			sanitizeErrors: boolean;
		},
		Reply
	>({
		entry: devEntry ?? entry,
		isolation: options.isolation,
		processLimits: options.processLimits,
		monitorProcesses: options.metrics,
		sharedMemory: options.sharedMemory,
		waitForReady: options.isolation === 'process',
		reserveForeground: options.reserveForeground,
		limit,
		maxPending,
		idleMs: idle,
		timeoutMs: timeout
	});
	if (hooks instanceof Set) hooks.add(scheduler.recycle);
	const dev = devEntry
		? registerDevPool(devEntry, scheduler.recycle)
		: undefined;
	function close() {
		shutdown.abort(new ComputeError('CLOSED'));
		dev?.close();
		if (hooks instanceof Set) hooks.delete(scheduler.recycle);
		return scheduler.close();
	}
	const observe = options.onTiming;
	const poolName = options.name ?? 'pool';
	// Keep only the last infrastructure incident and pressure counters even
	// when per-task timing is disabled. A completion proves subsequent progress.
	let lastIncident: 'EXIT' | 'STARTUP' | 'TIMEOUT' | null = null;
	let recovered = false,
		overloads = 0,
		denied = 0;
	const diagnostics = ({ stallMs = timeout }: { stallMs?: number } = {}) =>
		({
			package: '@absolutejs/compute',
			kind: 'compute-pool',
			contract: 1,
			observedAt: Date.now(),
			...scheduler.diagnostics(),
			stallMs: integer('stallMs', stallMs),
			lastIncident,
			recovered,
			overloads,
			denied
		}) as const;
	const measurements = options.metrics ? createMeasurements() : undefined;
	const measure = !!(measurements || observe);
	const metrics = () => {
		const { foregroundBusySeconds, backgroundBusySeconds, ...capacity } =
			scheduler.capacityStats();
		return {
			...capacity,
			processes: scheduler.processStats(),
			processGroup: measurements ? scheduler.processGroupStats?.() : undefined,
			timings: measurements
				? {
						...measurements.snapshot(),
						foregroundBusySeconds,
						backgroundBusySeconds
					}
				: undefined
		};
	};
	async function run<I, O>(
		task: ReturnType<typeof defineTask<I, O>>,
		input: NoInfer<I>,
		opts: RunOptions = {}
	): Promise<Awaited<O>> {
		const timing: ScheduleTiming | undefined = measure ? {} : undefined;
		const background = opts.background === true;
		const start = measure ? performance.now() : 0;
		let outcome: TaskTiming['outcome'] = 'failed';
		let busyMs: number | undefined;
		let executionMs: number | undefined;
		let held = 0;
		try {
			const binaryMiB =
				opts.binaryMiB ?? (input instanceof Uint8Array ? ceiling : undefined);
			let payload: unknown = input;
			if (binaryMiB !== undefined) {
				if (!processPool)
					throw new TypeError('Binary transport requires process isolation');
				opts.signal?.throwIfAborted();
				const max = binaryBudget(binaryMiB);
				if (ceiling !== undefined && binaryMiB > ceiling)
					throw new RangeError('binaryMiB exceeds the pool ceiling');
				checkBytes(input, max);
				if (input.byteLength > buffered - reserved)
					throw new ComputeError('OVERLOADED');
				held = input.byteLength;
				reserved += held;
				// A small subview must never snapshot its entire backing store.
				if (input.buffer.byteLength !== held) payload = new Uint8Array(input);
			}
			const completed = await scheduler.submit(
				{
					url: task.url,
					input: payload,
					measure,
					binaryMiB,
					maxReplyBytes,
					sanitizeErrors
				},
				opts,
				timing
			);
			busyMs = completed.busyMs;
			const { reply } = completed;
			executionMs = reply.executionMs;
			if (!reply.ok)
				throw Object.assign(new Error(reply.message), {
					name: reply.name,
					stack: reply.stack
				});
			let result = reply.value;
			if (binaryMiB === undefined) {
				checkBytes(result, maxReplyBytes);
				result = deserialize(result);
			}
			outcome = 'completed';
			return result as Awaited<O>;
		} catch (error) {
			if (opts.signal?.aborted && error === opts.signal.reason)
				outcome = 'aborted';
			else if (error instanceof ComputeError) outcome = error.code;
			throw error;
		} finally {
			reserved -= held;
			if (
				outcome === 'EXIT' ||
				outcome === 'STARTUP' ||
				outcome === 'TIMEOUT'
			) {
				lastIncident = outcome;
				recovered = false;
			} else if (outcome === 'completed' && lastIncident) recovered = true;
			else if (outcome === 'OVERLOADED') overloads++;
			else if (outcome === 'NO_CAPACITY') denied++;
			recordOutcome(poolName, outcome);
			if (measure) {
				const event: TaskTiming = {
					taskName: opts.taskName,
					background,
					queueMs: timing?.queueMs,
					executionMs,
					outcome,
					totalMs: performance.now() - start,
					busyMs
				};
				measurements?.record(event);
				// Defer observers past the scheduler transition. Never change a job's result
				// or trigger a Queue retry because a metrics exporter failed.
				if (observe)
					void Promise.resolve()
						.then(() => observe(event))
						.catch(() => {});
			}
		}
	}
	function stream(
		task: ReturnType<
			typeof defineTask<Uint8Array, Uint8Array | Promise<Uint8Array>>
		>,
		source: ReadableStream<Uint8Array>,
		opts: Omit<RunOptions, 'transfer'> & { chunkBytes?: number } = {}
	) {
		if (!processPool)
			throw new TypeError('Binary transport requires process isolation');
		const binaryMiB = opts.binaryMiB ?? ceiling ?? 1;
		if (ceiling !== undefined && binaryMiB > ceiling)
			throw new RangeError('binaryMiB exceeds the pool ceiling');
		const config = { ...opts, binaryMiB };
		return byteStream(
			source,
			(bytes, signal) => run(task, bytes, { ...config, signal }),
			config,
			shutdown.signal
		);
	}
	return { run, stream, stats: scheduler.stats, metrics, diagnostics, close };
}
export type ComputePool = ReturnType<typeof createPool>;

/** Bind a task to an existing pool without allocating or owning workers.
 * A Queue handler forwards the claim's signal and awaits result persistence
 * before reporting success. Queue retains responsibility for retries. */
export function bindTask<I, O>(
	pool: ComputePool,
	task: ReturnType<typeof defineTask<I, O>>,
	{
		taskName,
		timeoutMs,
		binaryMiB
	}: Pick<RunOptions, 'taskName' | 'timeoutMs' | 'binaryMiB'> = {}
) {
	const run = (input: I, options: RunOptions = {}) =>
		pool.run(task, input, { taskName, timeoutMs, binaryMiB, ...options });

	function handler<C extends { signal: AbortSignal }>(
		onResult: (result: Awaited<O>, context: C, input: I) => void | Promise<void>
	) {
		return async (input: I, context: C) => {
			const { signal } = context;
			const result = await run(input, { signal, background: true });
			signal.throwIfAborted();
			await onResult(result, context, input);
		};
	}

	return { run, handler };
}
