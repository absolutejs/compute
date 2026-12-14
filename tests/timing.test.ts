import { test, expect } from 'bun:test';
import { createPool, type TaskTiming } from '../src';
import task from './task';

test('timings cover waiting, execution, failures and admission without payloads', async () => {
	const events: TaskTiming[] = [];
	const pool = createPool({
		maxWorkers: 1,
		maxPending: 1,
		onTiming: (event) => {
			events.push(event);
		}
	});
	try {
		const busy = pool.run(task, { n: 111111, wait: 80 }, { taskName: 'first' });
		const queued = pool.run(task, { n: 222222 }, { taskName: 'second' });
		const rejected = pool.run(task, { n: 333333 }).catch((e) => e.code);
		expect(await rejected).toBe('OVERLOADED');
		await Promise.all([busy, queued]);
		await pool.run(task, { n: -1 }).catch(() => {});
		const controller = new AbortController();
		controller.abort('private reason');
		await pool
			.run(task, { n: 5 }, { signal: controller.signal })
			.catch(() => {});
		await pool
			.run(task, { wait: 500, n: 2 }, { timeoutMs: 10 })
			.catch(() => {});
		await pool.close();
		await pool.run(task, { n: 1 }).catch(() => {});
		expect(events.map((e) => e.outcome)).toEqual([
			'OVERLOADED',
			'completed',
			'completed',
			'failed',
			'aborted',
			'TIMEOUT',
			'CLOSED'
		]);
		const second = events.find((e) => e.taskName === 'second')!;
		expect(second.totalMs - second.busyMs!).toBeGreaterThan(50);
		for (const event of events)
			expect(Object.keys(event).sort()).toEqual([
				'background',
				'busyMs',
				'executionMs',
				'outcome',
				'queueMs',
				'taskName',
				'totalMs'
			]);
		expect(JSON.stringify(events)).not.toMatch(
			/private reason|negative|file:|task\.ts/
		);
	} finally {
		await pool.close();
	}
});

test('an exporter error never changes the task result', async () => {
	const pool = createPool({
		maxWorkers: 1,
		onTiming: async () => {
			throw new Error('exporter failed');
		}
	});
	try {
		expect(await pool.run(task, { n: 9 })).toEqual({ answer: 18 });
		expect(await pool.run(task, { n: -1 }).catch((e) => e.message)).toBe(
			'negative'
		);
	} finally {
		await pool.close();
	}
});
