import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { createJobRegistry, createQueueWorker } from '@absolutejs/queue';
import { bindTask, createPool } from '../../src';
import task from './task';
import { connect, jobs, root, waitFor } from './store';

const [, , , role, name] = process.argv;
const marker = (key: string) => join(root, name + '.' + key);
const { store, client } = connect();
// The HTTP cluster supplies the divisor. A separately started Queue
// process needs the whole deployment count specified explicitly.
const processes = role === 'shared' ? undefined : 2;
const pool = createPool({
	maxWorkers: 2,
	maxPending: 1,
	memoryMiB: 256,
	processes
});
const double = bindTask(pool, task);
const registry = createJobRegistry(jobs).on('double', async ({ n }, ctx) => {
	const result = await double.run(
		{ n, hold: role === 'crash' ? undefined : marker('release') },
		{ signal: ctx.signal }
	);
	// Saving the result and acknowledging the Queue claim are separate commits.
	await client`insert into results (id,answer) values (${ctx.id},${result}) on conflict (id) do nothing`;
	if (role === 'crash') {
		await Bun.write(marker('persisted'), 'ready');
		await Bun.sleep(30000);
	}
});
const worker = createQueueWorker({
	registry,
	store,
	workerId: name,
	concurrency: 1,
	requireClaimFencing: true
});
const app = new Elysia().get('/double', ({ request }) =>
	double.run({ n: 21 }, { signal: request.signal })
);
try {
	assert.equal(pool.stats().limit, 1);
	// A one-worker budget cannot be allocated across two processes.
	for (const constraint of [{ maxWorkers: 1 }, { memoryMiB: 128 }]) {
		const unavailable = createPool({ ...constraint, processes });
		try {
			await assert.rejects(unavailable.run(task, { n: 7 }), {
				code: 'NO_CAPACITY'
			});
			assert.equal(unavailable.stats().workers, 0);
		} finally {
			await unavailable.close();
		}
	}
	const run = role === 'http' ? undefined : worker.runOnce();
	if (run && role !== 'crash')
		await waitFor(
			() => Bun.file(marker('release.started')).exists(),
			'Queue work'
		);
	if (role === 'shared' || role === 'http') {
		app.listen({ hostname: '127.0.0.1', port: 0 });
		const reply = fetch(
			'http://127.0.0.1:' + app.server!.port + '/double'
		).then((r) => r.text());
		if (role === 'shared') {
			await waitFor(async () => pool.stats().pending === 1, 'pending HTTP');
			await assert.rejects(double.run({ n: 1 }), { code: 'OVERLOADED' });
			assert.equal(pool.stats().active, 1);
			await Bun.write(marker('saturated'), 'ready');
		}
		assert.equal(await reply, '42');
		await Bun.write(marker('http'), 'ready');
	}
	await run;
	if (run) assert.equal(worker.metrics().completed, 1);
	assert.equal(pool.stats().workers, 1);
	console.log(name, role, pool.stats());
} finally {
	if (app.server) await app.stop();
	await worker.stop();
	await pool.close();
	await client.end();
}
