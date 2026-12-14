import { expect, test } from 'bun:test';
import { bindTask, createPool } from '../src';
import task from './task';

test('auto keeps one foreground slot with two Queue handlers and a full backlog', async () => {
	const pool = createPool({
		maxWorkers: 2,
		processes: 1,
		reserveForeground: 'auto',
		maxPending: 1
	});
	try {
		if (pool.stats().limit < 2) return;
		const bound = bindTask(pool, task);
		const save = bound.handler(() => {});
		const ctx = { signal: new AbortController().signal };
		const a = save({ n: 1, wait: 350 }, ctx);
		const b = save({ n: 2, wait: 10 }, ctx);
		expect(pool.stats().active).toBe(1);
		expect(pool.stats().pending).toBe(1);
		const buffer = new ArrayBuffer(8);
		await expect(
			bound.run({ n: 4, buffer }, { background: true, transfer: [buffer] })
		).rejects.toMatchObject({ code: 'OVERLOADED' });
		expect(buffer.byteLength).toBe(8);
		const foreground = bound.run({ n: 3 });
		expect(pool.stats().active).toBe(2);
		expect(await foreground).toEqual({ answer: 6 });
		await Promise.all([a, b]);
		expect(pool.stats().pending).toBe(0);
	} finally {
		await pool.close();
	}
});
test('auto allows single worker Queue, explicit full reservation fails fast', async () => {
	for (const reserveForeground of ['auto', 1] as const) {
		const p = createPool({ maxWorkers: 1, reserveForeground });
		try {
			const job = p.run(task, { n: 2 }, { background: true });
			if (reserveForeground === 1)
				await expect(job).rejects.toMatchObject({ code: 'NO_CAPACITY' });
			else expect(await job).toEqual({ answer: 4 });
			expect(await p.run(task, { n: 1 })).toEqual({ answer: 2 });
		} finally {
			await p.close();
		}
	}
	expect(() => createPool({ reserveForeground: -1 })).toThrow(RangeError);
});
test('blocked work snapshots input and can be aborted without consuming capacity', async () => {
	const pool = createPool({ maxWorkers: 2, reserveForeground: 1 });
	try {
		if (pool.stats().limit < 2) return;
		const background = { background: true };
		const a = pool.run(task, { n: 0, wait: 150 }, background);
		const controller = new AbortController();
		const b = pool.run(
			task,
			{ n: 1 },
			{ ...background, signal: controller.signal }
		);
		const input = { n: 2 };
		const c = pool.run(task, input, background);
		input.n = 5;
		controller.abort();
		await expect(b).rejects.toBe(controller.signal.reason);
		expect(pool.stats().pending).toBe(1);
		await a;
		expect(await c).toEqual({ answer: 4 });
	} finally {
		await pool.close();
	}
});
