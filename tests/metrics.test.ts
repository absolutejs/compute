import { expect, test } from 'bun:test';
import { bindTask, createPool, type TaskTiming } from '../src';
import task from './task';

test('pool gauges split work and flag the reservation only when otherwise free', async () => {
	const pool = createPool({
		maxWorkers: 2,
		reserveForeground: 'auto',
		metrics: true,
		maxPending: 1
	});
	try {
		const limit = pool.stats().limit;
		if (limit !== 2) return;
		const job = bindTask(pool, task).handler(() => {});
		const context = { signal: new AbortController().signal };
		const a = job({ n: 1, wait: 150 }, context);
		const b = job({ n: 2 }, context);
		expect(pool.metrics()).toMatchObject({
			limit: 2,
			backgroundLimit: 1,
			maxPending: 1,
			active: 1,
			backgroundActive: 1,
			pending: 1,
			backgroundPending: 1,
			reservationBlocked: true
		});
		const first = pool.metrics().timings!.backgroundBusySeconds;
		const c = pool.run(task, { n: 3 });
		expect(pool.metrics()).toMatchObject({
			reservationBlocked: false,
			active: 2,
			backgroundActive: 1
		});
		await Promise.all([a, b, c]);
		const end = pool.metrics();
		expect(end.timings!.backgroundBusySeconds).toBeGreaterThan(first);
		expect(end.timings!.foregroundBusySeconds).toBeGreaterThan(0);
		expect(end.timings!.background.outcomes.completed).toBe(2);
		expect(end.timings!.foreground.outcomes.completed).toBe(1);
		expect(end.timings!.background.queueSeconds.sum).toBeGreaterThan(0.09);
		expect(end.timings!.background.executionSeconds.sum).toBeGreaterThan(0.09);
		expect(end.timings!.background.executionSeconds.sum).toBeLessThanOrEqual(
			end.timings!.backgroundBusySeconds
		);
	} finally {
		await pool.close();
	}
});
test('only admitted calls time the queue and only handler replies time execution', async () => {
	const events: TaskTiming[] = [];
	const pool = createPool({
		maxWorkers: 1,
		maxPending: 1,
		metrics: true,
		onTiming(event) {
			events.push(event);
			throw Error('observer');
		}
	});
	const controller = new AbortController();
	try {
		const first = pool.run(
			task,
			{ n: 758341, wait: 70 },
			{ taskName: 'sensitive' }
		);
		const waiting = pool
			.run(task, { n: 2 }, { signal: controller.signal })
			.catch((e) => e);
		await expect(pool.run(task, { n: 3 })).rejects.toMatchObject({
			code: 'OVERLOADED'
		});
		controller.abort('private');
		expect(await waiting).toBe('private');
		await first;
		expect(await pool.run(task, { n: -1 }).catch((e) => e.message)).toBe(
			'negative'
		);
		await expect(
			pool.run(task, { n: 2, wait: 500 }, { timeoutMs: 10 })
		).rejects.toMatchObject({ code: 'TIMEOUT' });
		await pool.close();
		await expect(pool.run(task, { n: 3 })).rejects.toMatchObject({
			code: 'CLOSED'
		});
		const m = pool.metrics().timings!.foreground;
		expect(m.outcomes).toMatchObject({
			aborted: 1,
			completed: 1,
			failed: 1,
			OVERLOADED: 1,
			TIMEOUT: 1,
			CLOSED: 1
		});
		expect(m.totalSeconds.count).toBe(6);
		expect(m.queueSeconds.count).toBe(4);
		expect(m.executionSeconds.count).toBe(2);
		expect(
			events.find((e) => e.outcome === 'TIMEOUT')?.executionMs
		).toBeUndefined();
		expect(
			events.find((e) => e.outcome === 'OVERLOADED')?.queueMs
		).toBeUndefined();
		expect(
			events.find((e) => e.outcome === 'completed')!.executionMs!
		).toBeGreaterThan(40);
		expect(JSON.stringify(m)).not.toMatch(
			/sensitive|negative|private|task\.ts/
		);
		m.outcomes.failed = 22;
		m.executionSeconds.buckets[0]!.count = 55;
		const next = pool.metrics().timings!.foreground;
		expect(next.outcomes.failed).toBe(1);
		expect(next.executionSeconds.buckets[0]!.count).toBeLessThanOrEqual(2);
		expect(next.executionSeconds.buckets.at(-1)!.count).toBe(2);
	} finally {
		await pool.close();
	}
});
test('gauges are available without collecting timings', async () => {
	const pool = createPool({ maxWorkers: 1, reserveForeground: 10 });
	try {
		expect(pool.metrics()).toMatchObject({
			backgroundLimit: 0,
			limit: 1,
			reservationBlocked: false
		});
		expect(pool.metrics().timings).toBeUndefined();
	} finally {
		await pool.close();
	}
});
