import { test, expect } from 'bun:test';
import { createPool } from '../src/index';
import task from './task';

test('closes active and waiting work and waits for exit', async () => {
	const pool = createPool({ maxWorkers: 1 });
	const done = Promise.allSettled([
		pool.run(task, { n: 1, wait: 500 }),
		pool.run(task, { n: 2 })
	]);
	await pool.close();
	expect(
		(await done).map(
			(result) => result.status === 'rejected' && result.reason.code
		)
	).toEqual(['CLOSED', 'CLOSED']);
	expect(pool.stats().workers).toBe(0);
});
test('queue deadline includes wait and is independent of active job', async () => {
	const pool = createPool({ maxWorkers: 1 });
	try {
		const active = pool.run(task, { n: 1, wait: 100 });
		const queued = pool
			.run(task, { n: 2 }, { timeoutMs: 20 })
			.catch((error) => error.code);
		expect(await queued).toBe('TIMEOUT');
		expect((await active).answer).toBe(2);
		expect(pool.stats().pending).toBe(0);
	} finally {
		await pool.close();
	}
});
test('insufficient budget never falls back to inline', async () => {
	const pool = createPool({ memoryMiB: 1 });
	expect(await pool.run(task, { n: 1 }).catch((error) => error.code)).toBe(
		'NO_CAPACITY'
	);
	await pool.close();
});
test('larger bursts stay bounded and preserve request identity', async () => {
	const pool = createPool({ maxWorkers: 2, maxPending: 20 });
	try {
		const jobs = Array.from({ length: 20 }, (_, n) =>
			pool.run(task, { n, wait: n % 3 })
		);
		expect(pool.stats().workers).toBeLessThanOrEqual(2);
		expect((await Promise.all(jobs)).map((x) => x.answer)).toEqual(
			jobs.map((_, n) => n * 2)
		);
	} finally {
		await pool.close();
	}
});

test('queued large transfers detach immediately and survive worker replacement', async () => {
	const pool = createPool({ maxWorkers: 1, maxPending: 1, timeoutMs: 4000 });
	try {
		for (let n = 0; n < 6; n++) {
			const controller = new AbortController();
			const active = pool
				.run(task, { n, wait: 3000 }, { signal: controller.signal })
				.catch((error) => error.name);
			const buffer = new ArrayBuffer(4 * 1024 * 1024);
			const size = buffer.byteLength;
			const queued = pool.run(task, { n, buffer }, { transfer: [buffer] });
			expect(buffer.byteLength).toBe(0);
			controller.abort();
			expect(await active).toBe('AbortError');
			expect((await queued).answer).toBe(n * 2 + size);
			expect(pool.stats()).toMatchObject({ active: 0, workers: 1, pending: 0 });
		}
	} finally {
		await pool.close();
	}
});
