import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
	createComputeHealthChecks,
	clearComputeHealthLog
} from '../src/health';
import { createPool, type ComputePool } from '../src/index';
import task from './task';

const pools: ComputePool[] = [];
const pool = (name?: string) => {
	const created = createPool({
		maxWorkers: 1,
		maxPending: 1,
		idleMs: 50,
		timeoutMs: 1500,
		...(name ? { name } : {})
	});
	pools.push(created);
	return created;
};
const check = () => {
	const [pools] = createComputeHealthChecks({ graceMs: 0 });
	if (!pools) throw new Error('no compute_pools');
	return pools.check();
};

beforeEach(clearComputeHealthLog);
afterEach(async () => {
	await Promise.all(pools.splice(0).map((created) => created.close()));
});

test("a handler throwing is the app's code, not the pool", async () => {
	const work = pool();
	await work.run(task, { n: 2 });
	for (let i = 0; i < 3; i += 1)
		await work.run(task, { n: -1 }).catch(() => undefined);
	expect(await check()).toMatchObject({
		observed: { failures: 0, successes: 4 },
		status: 'pass'
	});
});

test('workers dying mid-task fail the pool by its name', async () => {
	const work = pool('thumbnails');
	await pool('reports').run(task, { n: 1 });
	for (let i = 0; i < 3; i += 1)
		await work.run(task, { n: 1, exit: true }).catch(() => undefined);
	expect(await check()).toMatchObject({
		message:
			'A compute pool failed 3 times in a row: a worker died mid-task (a crash or a memory limit)',
		observed: { failing: ['thumbnails'], successes: 1 },
		status: 'fail'
	});
});

test('a timeout and a full pool warn; cancelling and closing count as neither', async () => {
	const work = pool();
	const slow = work.run(task, { n: 1, wait: 1000 }, { timeoutMs: 60 });
	const queued = work.run(task, { n: 3 });
	await work.run(task, { n: 4 }).catch(() => undefined);
	await slow.catch(() => undefined);
	await queued;
	expect(await check()).toMatchObject({
		observed: { failures: 2 },
		status: 'warn'
	});
	clearComputeHealthLog();
	const cancel = new AbortController();
	const cancelled = work
		.run(task, { n: 1, wait: 500 }, { signal: cancel.signal })
		.catch(() => undefined);
	cancel.abort();
	await cancelled;
	const closing = pool();
	const pending = closing.run(task, { n: 1, wait: 500 }).catch(() => undefined);
	await closing.close();
	await pending;
	expect(await check()).toMatchObject({
		observed: { failures: 0, successes: 0 },
		status: 'pass'
	});
});
