import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createJobRegistry, createQueueWorker } from '@absolutejs/queue';
import { bindTask, createPool } from '../../src';
import { connect, jobs, root, waitFor } from './store';
import task from './task';

export async function outages() {
	let disconnected = false;
	const { client, store } = connect(1, () => {
		disconnected = true;
	});
	const { client: admin } = connect(1);
	const pool = createPool({ maxWorkers: 1 });
	const double = bindTask(pool, task);
	const signal = (action: string) =>
		Bun.write(join(root, 'control', action), '1');
	const boot = async () =>
		(await admin`select pg_postmaster_start_time() as boot`)[0]!.boot.getTime();
	async function interrupt(phase: 'claim' | 'save' | 'rollback', id: string) {
		const child = Bun.spawn(
			[
				process.execPath,
				'--no-env-file',
				join(import.meta.dir, 'interrupt.ts'),
				root,
				phase,
				id
			],
			{ stderr: 'pipe' }
		);
		const stderr = new Response(child.stderr).text();
		try {
			const file = () => Bun.file(join(root, phase + '.pid'));
			await waitFor(
				async () => (await file().exists()) && Number(await file().text()) > 0,
				'child pid'
			);
			const pid = Number(await file().text());
			await waitFor(
				async () =>
					phase === 'rollback'
						? (
								await admin`select 1 from pg_stat_activity where pid=${pid} and state='idle in transaction' and query like 'insert into results%'`
							).length > 0
						: phase === 'claim'
							? (
									await admin`select 1 from pg_locks where pid=${pid} and not granted`
								).length > 0
							: (
									await admin`select 1 from pg_stat_activity where pid=${pid} and wait_event='PgSleep'`
								).length > 0,
				phase
			);
			const [row] =
				await admin`select pg_terminate_backend(${pid},2000) as stopped`;
			assert.equal(row!.stopped, true);
			await waitFor(async () => child.exitCode !== null, 'client exit');
			const log = await stderr;
			if (phase === 'claim') {
				assert.equal(child.exitCode, 0, log);
				assert.doesNotMatch(log, /socket\.write/);
				return;
			}
			if (phase === 'rollback') assert.match(log, /rollback after close/);
			if (child.exitCode !== 42 || log.includes('socket.write')) {
				assert.equal([1, 42, 43].includes(child.exitCode!), true);
				assert.match(log, /socket\.write/);
				console.warn(
					'Driver exited during',
					phase,
					'with socket.write failure. Supervisor restart required.'
				);
			} else console.log('Driver rejected interrupted', phase);
		} finally {
			if (child.exitCode === null) child.kill();
			await child.exited;
		}
	}
	let errors = 0;
	let saves = 0;
	const registry = createJobRegistry(jobs).on('double', async ({ n }, ctx) => {
		const answer = await double.run({ n });
		const rows =
			await client`insert into results(id,answer) values (${ctx.id},${answer}) on conflict do nothing returning id`;
		if (++saves === 1) {
			assert.equal(rows.length, 1);
			await signal('stop');
			await waitFor(async () => disconnected, 'database disconnected');
		} else assert.equal(rows.length, 0);
	});
	const worker = createQueueWorker({
		registry,
		store,
		concurrency: 1,
		requireClaimFencing: true,
		leaseMs: 1200,
		pollIntervalMs: 100,
		backoff: () => 0,
		onError: () => {
			errors++;
		}
	});
	try {
		const before = await boot();
		const reconnect = await store.enqueue({
			kind: 'double',
			payload: { n: 5 },
			maxAttempts: 2
		});
		await interrupt('claim', reconnect);
		const recovered = await store.get!(reconnect);
		assert.equal(recovered?.status, 'done');
		assert.equal(recovered?.attempts, 0);
		console.log(
			'PASS interrupted claim rejected, same client reclaimed and fenced completion succeeded'
		);
		const id = await store.enqueue({
			kind: 'double',
			payload: { n: 21 },
			maxAttempts: 3
		});
		await interrupt('save', id);
		await interrupt('rollback', id);
		assert.equal(
			(await client`select 1 from results where id=${id}`).length,
			0
		);
		console.log('PASS interrupted result transaction rolled back');

		worker.start();
		await waitFor(
			async () => saves === 1 && errors >= 2,
			'failed acknowledgment and polling'
		);
		await assert.rejects(async () => admin`select 1`);
		await signal('start');
		await waitFor(
			async () => worker.metrics().completed === 1,
			'worker recovery'
		);
		await worker.stop();
		assert.ok((await boot()) > before);
		assert.equal(worker.metrics().reaped, 1);
		assert.equal(saves, 2);
		assert.equal((await store.get!(id))?.status, 'done');
		assert.deepEqual(
			(await client`select answer from results where id=${id}`).map(
				(r) => r.answer
			),
			[42]
		);
		console.log(
			'PASS PostgreSQL restart before acknowledgment, same worker recovered, one lease reaped and one result'
		);
	} finally {
		await worker.stop();
		await pool.close();
		await Promise.all([client.end(), admin.end()]);
	}
}
