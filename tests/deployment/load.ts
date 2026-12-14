import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { createJobRegistry, createQueueWorker } from '@absolutejs/queue';
import { createPool } from '../../src';
import { connect, jobs, root, waitFor } from './store';
import cpu from './cpu';

const [, , , role, name] = process.argv;
const path = (key: string) => join(root, name + '.' + key);
const count =
	role === 'shared' || role === 'reserved' ? 2 : role === 'queue' ? 1 : 0;
const pool = createPool({
	maxWorkers: 2,
	reserveForeground: role === 'reserved' ? 'auto' : 0,
	processes: role === 'queue' || role === 'http' ? 2 : 1,
	maxPending: 32
});
assert.equal(pool.stats().limit, role === 'http' || role === 'queue' ? 1 : 2);
const app = new Elysia().get('/work', () => pool.run(cpu, 2000));
const { client, store } = connect();
let stopping = false;
const times: number[] = [];
const expected = cpu.execute(80000);
const registry = createJobRegistry(jobs).on('double', async ({ n }) => {
	assert.equal(n, 80000);
	while (!stopping) {
		assert.equal(await pool.run(cpu, n, { background: true }), expected);
		times.push(Date.now());
		if (times.length > 100000) throw Error('Exceeded sample cap');
	}
});
const queue = createQueueWorker({
	store,
	registry,
	requireClaimFencing: true,
	concurrency: count || 1,
	leaseMs: 60000
});
try {
	if (count) {
		for (let i = 0; i < count; i++)
			await store.enqueue({
				kind: 'double',
				payload: { n: 80000 },
				maxAttempts: 1
			});
	}
	const running = count ? queue.runOnce() : undefined;
	if (count)
		await waitFor(
			async () => queue.metrics().active === count && times.length >= count,
			'busy queue'
		);
	if (role !== 'queue') app.listen({ hostname: '127.0.0.1', port: 0 });
	await Bun.write(path('ready'), String(app.server?.port ?? 0));
	await waitFor(() => Bun.file(path('stop')).exists(), 'load end');
	stopping = true;
	await running;
	assert.equal(queue.metrics().completed, count);
	if (count) await Bun.write(path('times'), JSON.stringify(times));
} finally {
	stopping = true;
	if (app.server) await app.stop();
	await queue.stop();
	await pool.close();
	await client.end();
}
