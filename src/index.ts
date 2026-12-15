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
	/** Optional static label for telemetry. Never pass request data here. */
	taskName?: string;
}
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
	/** Run handlers in reusable Bun child processes. Defaults to worker threads. */
	isolation?: 'thread' | 'process';
	/** Hard limits shared by this pool's children. Requires Linux cgroup v2. */
	processLimits?: ProcessLimits;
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
		{ url: string; input: unknown; measure?: boolean },
		Reply
	>({
		entry: devEntry ?? entry,
		isolation: options.isolation,
		processLimits: options.processLimits,
		monitorProcesses: options.metrics,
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
		dev?.close();
		if (hooks instanceof Set) hooks.delete(scheduler.recycle);
		return scheduler.close();
	}
	const observe = options.onTiming;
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
		try {
			const completed = await scheduler.submit(
				{ url: task.url, input, measure },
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
			outcome = 'completed';
			return reply.value as Awaited<O>;
		} catch (error) {
			if (opts.signal?.aborted && error === opts.signal.reason)
				outcome = 'aborted';
			else if (error instanceof ComputeError) outcome = error.code;
			throw error;
		} finally {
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
	return { run, stats: scheduler.stats, metrics, close };
}
export type ComputePool = ReturnType<typeof createPool>;

/** Bind a task to an existing pool without allocating or owning workers.
 * A Queue handler forwards the claim's signal and awaits result persistence
 * before reporting success. Queue retains responsibility for retries. */
export function bindTask<I, O>(
	pool: ComputePool,
	task: ReturnType<typeof defineTask<I, O>>,
	{ taskName, timeoutMs }: Pick<RunOptions, 'taskName' | 'timeoutMs'> = {}
) {
	const run = (input: I, options: RunOptions = {}) =>
		pool.run(task, input, { taskName, timeoutMs, ...options });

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
