import { expect, test } from 'bun:test';
import {
	createInMemoryJobStore,
	createJobRegistry,
	createQueueWorker,
	defineJobs,
	t
} from '@absolutejs/queue';
import { bindTask, createPool } from '../src';
import task from './task';

const jobs = defineJobs({ double: t.Object({ n: t.Number() }) });
function fixture() {
	const pool = createPool({ maxWorkers: 1, maxPending: 1 });
	const store = createInMemoryJobStore(jobs);
	const registry = createJobRegistry(jobs);
	const enqueue = (n: number) =>
		store.enqueue({ kind: 'double', payload: { n }, maxAttempts: 2 });
	const worker = createQueueWorker({
		store,
		registry,
		concurrency: 2,
		requireClaimFencing: true,
		backoff: () => 0
	});
	return { pool, store, registry, worker, enqueue };
}

test('Queue retries a failed task exactly once with a fresh claim', async () => {
	const { pool, store, registry, worker, enqueue } = fixture();
	const claims = new Set<string>();
	registry.on('double', async ({ n }, { signal, attempts, claimToken }) => {
		claims.add(claimToken!);
		await pool.run(task, { n: attempts === 0 ? -1 : n }, { signal });
	});
	try {
		const id = await enqueue(7);
		await worker.runOnce();
		expect(await store.get!(id)).toMatchObject({
			status: 'pending',
			attempts: 1
		});
		await worker.runOnce();
		expect(await store.get!(id)).toMatchObject({ status: 'done' });
		expect(worker.metrics()).toMatchObject({
			completed: 1,
			retried: 1,
			failed: 0,
			deadLettered: 0
		});
		expect(claims.size).toBe(2);
	} finally {
		await worker.stop();
		await pool.close();
	}
});

test('a stale completion cannot finish a reclaimed job', async () => {
	const { pool, store, registry, worker, enqueue } = fixture();
	const started = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	registry.on('double', async (payload, { signal }) => {
		const result = pool.run(task, payload, { signal });
		started.resolve();
		await result;
		await resume.promise;
	});
	try {
		const id = await enqueue(5);
		const run = worker.runOnce();
		await started.promise;
		const now = Date.now();
		expect(await store.reapStuck({ leaseMs: 1, now: now + 10 })).toBe(1);
		const [other] = await store.claimDue({
			workerId: 'replacement',
			now: now + 11,
			limit: 1
		});
		resume.resolve();
		await run;
		expect(worker.metrics().completed).toBe(0);
		expect(await store.get!(id)).toMatchObject({
			status: 'claimed',
			claimToken: other!.claimToken
		});
		expect(await store.completeClaim!(id, other!.claimToken!)).toBe(true);
	} finally {
		resume.resolve();
		await worker.stop();
		await pool.close();
	}
});

test('drain finishes running and queued work, leaving unclaimed jobs for the next worker', async () => {
	const { pool, store, registry, worker, enqueue } = fixture();
	const full = Promise.withResolvers<void>();
	registry.on('double', async (payload, { signal }) => {
		const job = pool.run(task, { ...payload, wait: 40 }, { signal });
		if (pool.stats().pending === 1) full.resolve();
		await job;
	});
	try {
		const ids = await Promise.all([enqueue(1), enqueue(2), enqueue(3)]);
		const run = worker.runOnce();
		await full.promise;
		worker.drain();
		await run;
		expect(await worker.runOnce()).toBe(0);
		expect(worker.metrics()).toMatchObject({ active: 0, completed: 2 });
		expect((await store.get!(ids[2]!))?.status).toBe('pending');
	} finally {
		await worker.stop();
		await pool.close();
	}
});

test('Queue timeout aborts active work and the next attempt can claim the slot', async () => {
	const { store, pool, registry, enqueue } = fixture();
	const worker = createQueueWorker({
		store,
		registry,
		handlerTimeoutMs: 800,
		backoff: () => 0
	});
	let aborted = false;
	registry.on('double', async ({ n }, { signal, attempts }) => {
		signal.addEventListener(
			'abort',
			() => {
				aborted = true;
			},
			{ once: true }
		);
		await pool.run(task, { n, wait: attempts === 0 ? 3000 : 0 }, { signal });
	});
	try {
		const id = await enqueue(5);
		await worker.runOnce();
		expect(aborted).toBe(true);
		expect(pool.stats().active).toBe(0);
		await worker.runOnce();
		expect((await store.get!(id))?.status).toBe('done');
	} finally {
		await worker.stop();
		await pool.close();
	}
});

test('Queue awaits a bound task write and retries the same job on write failure', async () => {
	const { pool, store, registry, worker, enqueue } = fixture();
	const writes: string[] = [];
	const double = bindTask(pool, task);
	registry.on(
		'double',
		double.handler(async ({ answer }, { id, attempts }) => {
			await Bun.sleep(1);
			writes.push(id + '=' + answer);
			if (attempts === 0) throw new Error('transient write failure');
		})
	);
	try {
		const id = await enqueue(6);
		await worker.runOnce();
		expect((await store.get!(id))?.status).toBe('pending');
		await worker.runOnce();
		expect((await store.get!(id))?.status).toBe('done');
		expect(writes).toEqual([id + '=12', id + '=12']);
	} finally {
		await worker.stop();
		await pool.close();
	}
});
