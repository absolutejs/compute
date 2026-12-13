import { test, expect, afterEach } from 'bun:test';
import { capacity, createPool, type ComputePool } from '../src/index';
import task from './task';
let pool: ComputePool;
function start() {
	return (pool = createPool({
		maxWorkers: 1,
		maxPending: 1,
		idleMs: 50,
		timeoutMs: 1500
	}));
}
afterEach(async () => {
	await pool?.close();
});
test('lazy, persistent, typed, off thread and idle cleanup', async () => {
	start();
	expect(pool.stats().workers).toBe(0);
	if (false) {
		// @ts-expect-error wrong task input
		await pool.run(task, { n: 'bad' });
	}
	const buffer = new ArrayBuffer(8);
	const result = pool.run(task, { n: 2, buffer }, { transfer: [buffer] });
	expect(buffer.byteLength).toBe(0);
	expect((await result).answer).toBe(12);
	expect(await pool.run(task, { n: -1 }).catch((e) => e.message)).toBe(
		'negative'
	);
	expect(await pool.run(task, { n: 3 })).toEqual({ answer: 6 });
	await Bun.sleep(200);
	expect(pool.stats().workers).toBe(0);
});
test('backpressure, snapshot queued input, timeout, recovery', async () => {
	start();
	const first = pool.run(task, { n: 1, wait: 1000 }, { timeoutMs: 60 });
	const data = { n: 3 };
	const second = pool.run(task, data);
	data.n = 5;
	await expect(pool.run(task, data)).rejects.toThrow('OVERLOADED');
	await expect(first).rejects.toThrow('TIMEOUT');
	expect((await second).answer).toBe(6);
});
test('abort queued and active work and close idempotently', async () => {
	start();
	const c = new AbortController();
	const active = pool.run(task, { n: 1, wait: 1000 }, { signal: c.signal });
	const queued = pool.run(task, { n: 2 }, { signal: c.signal });
	const assertions = Promise.allSettled([active, queued]);
	c.abort(new Error('stop'));
	expect(
		(await assertions).map((r) => r.status === 'rejected' && r.reason.message)
	).toEqual(['stop', 'stop']);
	expect((await pool.run(task, { n: 3 })).answer).toBe(6);
	await Promise.all([pool.close(), pool.close()]);
	await expect(pool.run(task, { n: 1 })).rejects.toThrow('CLOSED');
});
test('crash releases capacity', async () => {
	start();
	await expect(pool.run(task, { n: 0, exit: true })).rejects.toThrow();
	expect((await pool.run(task, { n: 3 })).answer).toBe(6);
});
test('cluster budget cannot multiply', () => {
	const hardware = { cpu: 8, bytes: 2 ** 30 };
	expect(capacity({ processes: 2 }, hardware)).toBe(2);
	expect(capacity({ processes: 8 }, hardware)).toBe(0);
	expect(capacity({ processes: 1 }, { cpu: 4, bytes: 128 * 2 ** 20 })).toBe(0);
});
