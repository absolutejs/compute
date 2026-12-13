import { createScheduler, type RunOptions } from './scheduler.js';
export { ComputeError, type RunOptions } from './scheduler.js';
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
	async function run<I, O>(
		task: ReturnType<typeof defineTask<I, O>>,
		input: NoInfer<I>,
		opts: RunOptions = {}
	): Promise<Awaited<O>> {
		const { reply } = await scheduler.submit({ url: task.url, input }, opts);
		if (!reply.ok)
			throw Object.assign(new Error(reply.message), {
				name: reply.name,
				stack: reply.stack
			});
		return reply.value as Awaited<O>;
	}
	return { run, stats: scheduler.stats, close: scheduler.close };
}
export type ComputePool = ReturnType<typeof createPool>;
