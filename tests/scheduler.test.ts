import { expect, test } from 'bun:test';
import { createScheduler } from '../src/scheduler';
import { resources } from '../src/budget';

test('a missing handshake fails only unstarted work and stops spawning', async () => {
	const pool = createScheduler({
		entry: new URL('../src/thread.ts', import.meta.url),
		limit: 2,
		maxPending: 8,
		idleMs: 50,
		waitForReady: true,
		startupMs: 100
	});
	try {
		const results = await Promise.allSettled(
			Array.from({ length: 6 }, () => pool.submit({}))
		);
		expect(
			results.map((r) => r.status === 'rejected' && r.reason.code)
		).toEqual(Array(6).fill('STARTUP'));
	} finally {
		await pool.close();
	}
	expect(pool.stats().workers).toBe(0);
});
test('less available memory in a parent slice limits the pool', () => {
	const files: Record<string, string> = {
		'/proc/self/cgroup': '0::/parent/task',
		'/sys/fs/cgroup/parent/memory.max': '1000',
		'/sys/fs/cgroup/parent/memory.current': '200'
	};
	expect(resources((path) => files[path] ?? '', 4096).bytes).toBe(800);
});
