import {
	createScheduler,
	ComputeError,
	type RunOptions as ScheduleOptions
} from './scheduler.js';
export { ComputeError } from './scheduler.js';
import { capacity, integer, type Budget } from './budget.js';
export { capacity } from './budget.js';

export function defineTask<I, O>(url: string, execute: (input: I) => O) {
	if (!url.startsWith('file:')) throw new TypeError('Expected import.meta.url');
	return { url, execute } as const;
}
export interface RunOptions extends ScheduleOptions {
	/** Optional static label for telemetry. Never pass request data here. */
	taskName?: string;
}
export interface TaskTiming {
	readonly taskName?: string;
	readonly outcome: 'completed' | 'failed' | 'aborted' | ComputeError['code'];
	readonly totalMs: number;
	/** Only available when the worker replied. Includes transport and startup. */
	readonly busyMs?: number;
}
export interface PoolOptions extends Budget {
	/** Best effort. Observers receive no inputs, outputs, module paths or errors. */
	onTiming?: (timing: TaskTiming) => void | Promise<void>;

	maxPending?: number;
	idleMs?: number;
	timeoutMs?: number;
}
type Reply = { id: number } & (
	| { ok: true; value: unknown }
	| { ok: false; message: string; name: string; stack?: string }
);
const entry = new URL(
	import.meta.url.endsWith('.ts') ? './thread.ts' : './thread.js',
	import.meta.url
);

export function createPool(options: PoolOptions = {}) {
	const limit = capacity(options);
	const maxPending = integer('maxPending', options.maxPending ?? 32, 0);
	const idle = integer('idleMs', options.idleMs ?? 10000);
	const timeout = integer('timeoutMs', options.timeoutMs ?? 30000);

	const scheduler = createScheduler<{ url: string; input: unknown }, Reply>({
		entry,
		limit,
		maxPending,
		idleMs: idle,
		timeoutMs: timeout
	});
	const observe = options.onTiming;
	async function run<I, O>(
		task: ReturnType<typeof defineTask<I, O>>,
		input: NoInfer<I>,
		opts: RunOptions = {}
	): Promise<Awaited<O>> {
		const start = observe ? performance.now() : 0;
		let outcome: TaskTiming['outcome'] = 'failed';
		let busyMs: number | undefined;
		try {
			const completed = await scheduler.submit({ url: task.url, input }, opts);
			busyMs = completed.busyMs;
			const { reply } = completed;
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
			if (observe) {
				const event: TaskTiming = {
					taskName: opts.taskName,
					outcome,
					totalMs: performance.now() - start,
					busyMs
				};
				// Defer observers past the scheduler transition. Never change a job's result
				// or trigger a Queue retry because a metrics exporter failed.
				void Promise.resolve()
					.then(() => observe(event))
					.catch(() => {});
			}
		}
	}
	return { run, stats: scheduler.stats, close: scheduler.close };
}
export type ComputePool = ReturnType<typeof createPool>;
