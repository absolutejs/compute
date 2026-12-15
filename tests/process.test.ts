import { expect, test } from 'bun:test';
import { createPool, bindTask } from '../src/index';
import task from './processTask';
test('process isolation is explicit, bounded and recovers after worker exit', async () => {
	const value = new Uint8Array([11, 12, 13]).subarray(1);
	const pool = createPool({
		maxWorkers: 1,
		workerMiB: 64,
		reserveMiB: 96,
		isolation: 'process',
		maxPending: 2,
		metrics: true
	});
	const run = bindTask(pool, task).run;
	try {
		const first = await run({ value });
		expect(first.pid).not.toBe(process.pid);
		expect(first.value).toEqual(value);
		const [live] = pool.metrics().processes!;
		expect(live).toMatchObject({
			slot: 0,
			state: 'idle',
			starts: 1,
			unexpectedExits: 0,
			restarts: 0
		});
		expect(live!.usage!.rssBytes).toBeGreaterThan(0);
		expect(live!.usage!.cpuSeconds).toBeGreaterThanOrEqual(0);
		expect(live).not.toHaveProperty('pid');
		expect(JSON.stringify(pool.metrics())).not.toContain('processTask');
		for (let i = 0; i < 12; i++)
			expect((await run({ value })).pid).toBe(first.pid);
		await expect(run({ value, action: 'throw' })).rejects.toThrow(
			'invalid value'
		);
		expect((await run({ value })).pid).toBe(first.pid);
		const crash = run({ value, action: 'exit' });
		const queued = run({ value }, { background: true });
		await expect(crash).rejects.toMatchObject({ code: 'EXIT' });
		const second = await queued;
		expect(second.pid).not.toBe(first.pid);
		expect(pool.metrics().processes).toMatchObject([
			{ starts: 2, restarts: 1, unexpectedExits: 1 }
		]);
		expect(pool.metrics().timings?.foreground.outcomes.EXIT).toBe(1);
		expect(pool.metrics().timings?.background.outcomes.completed).toBe(1);
		await expect(
			run({ value, action: 'hang' }, { timeoutMs: 75 })
		).rejects.toMatchObject({ code: 'TIMEOUT' });
		expect((await run({ value })).pid).not.toBe(second.pid);
		await expect(run({ value }, { transfer: [value.buffer] })).rejects.toThrow(
			'transfer'
		);
		expect(value.byteLength).toBe(2);
	} finally {
		await pool.close();
	}
	expect(pool.stats().workers).toBe(0);
	expect(pool.metrics().processes).toEqual([
		{
			slot: 0,
			state: 'stopped',
			usage: undefined,
			starts: 3,
			restarts: 1,
			unexpectedExits: 1
		}
	]);
});
test('process-only tasks fail closed on the server and in threads', async () => {
	const pool = createPool({ maxWorkers: 1, workerMiB: 64, reserveMiB: 96 });
	const value = new Uint8Array();
	try {
		expect(pool.metrics().processes).toBeUndefined();
		expect(() => task.execute({ value })).toThrow('isolation');
		await expect(pool.run(task, { value })).rejects.toThrow('isolation');
	} finally {
		await pool.close();
	}
});

test('cancellation replaces a busy process without retrying or exceeding one slot', async () => {
	const pool = createPool({
		maxWorkers: 1,
		workerMiB: 64,
		reserveMiB: 96,
		isolation: 'process',
		maxPending: 1
	});
	const value = new Uint8Array([1]);
	const ctrl = new AbortController();
	try {
		expect(pool.metrics().processes).toBeUndefined();
		const initial = await pool.run(task, { value });
		const waiting = pool.run(
			task,
			{ value, action: 'hang' },
			{ signal: ctrl.signal }
		);
		const queued = pool.run(task, { value });
		await expect(pool.run(task, { value })).rejects.toMatchObject({
			code: 'OVERLOADED'
		});
		ctrl.abort(new Error('cancel'));
		await expect(waiting).rejects.toThrow('cancel');
		expect(pool.stats().workers).toBeLessThanOrEqual(1);
		expect((await queued).pid).not.toBe(initial.pid);
	} finally {
		await pool.close();
	}
});

test('a synchronous job cannot stall a live process scrape', async () => {
	const pool = createPool({
		isolation: 'process',
		metrics: true,
		maxWorkers: 1,
		workerMiB: 64,
		reserveMiB: 96
	});
	const value = new Uint8Array();
	try {
		expect(pool.metrics().processes).toEqual([]);
		await pool.run(task, { value });
		const before = pool.metrics().processes![0]!.usage!;
		const active = pool.run(
			task,
			{ value, action: 'busy' },
			{ background: true }
		);
		await Bun.sleep(100);
		const slot = pool.metrics().processes![0]!;
		await active;
		expect(slot.state).toBe('background');
		expect(slot.usage!.rssBytes).toBeGreaterThan(0);
		expect(slot.usage!.ageSeconds).toBe(0);
		expect(slot.usage!.cpuSeconds).toBeGreaterThan(before.cpuSeconds);
		expect(slot.usage!.rssBytes).toBeGreaterThan(1024 * 1024);
	} finally {
		await pool.close();
	}
});

test('hard limits fail closed outside a delegated Linux worker group', () => {
	const processLimits = { parent: '/tmp', cpuPercent: 50 };
	expect(() => createPool({ processLimits })).toThrow('isolation');
	const options = { isolation: 'process' } as const;
	expect(() => createPool({ ...options, processLimits })).toThrow('cgroup v2');
	if (process.platform === 'linux') {
		expect(() =>
			createPool({ ...options, processLimits: { parent: '/tmp' } })
		).toThrow('Specify');
		expect(() =>
			createPool({
				...options,
				processLimits: { parent: 'relative', maxTasks: 20 }
			})
		).toThrow('absolute');
		for (const invalid of [0, -1, 0.25, NaN, Infinity]) {
			for (const field of ['memoryMiB', 'cpuPercent', 'maxTasks']) {
				expect(() =>
					createPool({
						...options,
						processLimits: { ...processLimits, [field]: invalid }
					})
				).toThrow(field);
			}
		}
	}
});
