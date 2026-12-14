import { outages } from './outages';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createJobRegistry, createQueueWorker } from '@absolutejs/queue';
import { bindTask, createPool } from '../../src';
import { connect, jobs, root, waitFor } from './store';
import task from './task';

const { client, store } = connect();
const children = new Set<Bun.Subprocess>();
function launch(role: string, name: string, index: number) {
	const child = Bun.spawn(
		[
			process.execPath,
			'--no-env-file',
			join(import.meta.dir, 'process.ts'),
			root,
			role,
			name
		],
		{
			env: {
				...process.env,
				ABSOLUTE_CLUSTER_WORKERS: role === 'shared' ? '2' : undefined,
				ABSOLUTE_CLUSTER_WORKER: String(index)
			},
			stdout: 'inherit',
			stderr: 'inherit'
		}
	);
	children.add(child);
	void child.exited.then(() => children.delete(child));
	return child;
}
const file = (name: string) => Bun.file(join(root, name));
const wait = (name: string) => waitFor(() => file(name).exists(), name);
const release = (name: string) =>
	Bun.write(join(root, name + '.release'), 'run');
const enqueue = (n: number, maxAttempts = 2) =>
	store.enqueue({ kind: 'double', payload: { n }, maxAttempts });
async function checkResult(
	id: Awaited<ReturnType<typeof enqueue>>,
	answer: number
) {
	const rows = await client`select answer from results where id=${id}`;
	assert.deepEqual(
		rows.map((r) => r.answer),
		[answer]
	);
	assert.equal((await store.get!(id))?.status, 'done');
}
async function shared() {
	const ids = await Promise.all([enqueue(3), enqueue(4)]);
	const first = launch('shared', 'first', 0),
		second = launch('shared', 'second', 1);
	await Promise.all([wait('first.saturated'), wait('second.saturated')]);
	assert.equal((await store.countByStatus!()).claimed, 2);
	for (const name of ['first', 'second']) {
		assert.equal(await file(name + '.http').exists(), false);
		await release(name);
	}
	assert.deepEqual(await Promise.all([first.exited, second.exited]), [0, 0]);
	await checkResult(ids[0], 6);
	await checkResult(ids[1], 8);
	console.log(
		'PASS shared: two Queue jobs simultaneously active, one pending HTTP per process, overflow rejected'
	);
}
async function dedicated() {
	const id = await enqueue(5);
	const queue = launch('queue', 'dedicated', 0);
	await wait('dedicated.release.started');
	const http = launch('http', 'web', 1);
	await wait('web.http');
	assert.equal((await store.get!(id))?.status, 'claimed');
	await release('dedicated');
	assert.deepEqual(await Promise.all([queue.exited, http.exited]), [0, 0]);
	await checkResult(id, 10);
	console.log('PASS dedicated: HTTP completed while Queue was blocked');
}
async function recover(afterWrite: boolean) {
	const name = afterWrite ? 'persisted' : 'running';
	const id = await enqueue(7);
	const child = launch(afterWrite ? 'crash' : 'queue', name, 0);
	await wait(name + (afterWrite ? '.persisted' : '.release.started'));
	const claim = await store.get!(id);
	assert.ok(claim?.claimToken && claim.lockedAt);
	child.kill('SIGKILL');
	await child.exited;
	assert.equal(child.signalCode, 'SIGKILL');
	// Use an injected clock for the exact boundary and the real Queue
	// polling clock in the other scenario.
	const leaseMs = afterWrite ? 60000 : Date.now() - claim.lockedAt + 250;
	const now = claim.lockedAt + leaseMs;
	assert.equal(await store.reapStuck({ leaseMs, now: now - 1 }), 0);
	const other = connect();
	const pool = createPool({ maxWorkers: 1 });
	const tokens: string[] = [];
	const registry = createJobRegistry(jobs).on(
		'double',
		bindTask(pool, task).handler(async (answer, context) => {
			assert.equal(context.attempts, 1);
			assert.ok(context.claimToken && context.claimToken !== claim.claimToken);
			tokens.push(context.claimToken);
			assert.equal(await store.completeClaim!(id, claim.claimToken!), false);
			assert.equal(
				await store.failClaim!(id, claim.claimToken!, {
					dead: true,
					error: 'late'
				}),
				false
			);
			assert.equal((await store.get!(id))?.claimToken, context.claimToken);
			const inserted =
				await client`insert into results (id,answer) values (${id},${answer}) on conflict (id) do nothing returning id`;
			assert.equal(inserted.length, afterWrite ? 0 : 1);
		})
	);
	const workers = [store, other.store].map((s, i) =>
		createQueueWorker({
			registry,
			store: s,
			concurrency: 1,
			workerId: 'winner-' + i,
			leaseMs,
			requireClaimFencing: true
		})
	);
	try {
		if (afterWrite) {
			const counts = await Promise.all([
				store.reapStuck({ leaseMs, now }),
				other.store.reapStuck({ leaseMs, now })
			]);
			assert.equal(counts[0] + counts[1], 1);
		} else {
			await waitFor(async () => Date.now() >= now, 'real lease expiry');
		}
		await Promise.all(workers.map((w) => w.runOnce()));
		assert.equal(
			workers.reduce((n, w) => n + w.metrics().reaped, 0),
			afterWrite ? 0 : 1
		);
		assert.equal(tokens.length, 1);
		assert.equal(
			workers.reduce((n, w) => n + w.metrics().completed, 0),
			1
		);
		await checkResult(id, 14);
		assert.equal(await store.reapStuck({ leaseMs, now: now + leaseMs }), 0);
		console.log(
			'PASS crash during ' +
				name +
				': expired once, fresh claim, stale completion and failure fenced, one durable result'
		);
	} finally {
		await Promise.all(workers.map((w) => w.stop()));
		await pool.close();
		await other.client.end();
	}
}
try {
	await client`create table queue_jobs (
 id varchar(255) primary key,kind text not null,payload jsonb not null,
 status text not null default 'pending',run_at bigint not null,
 attempts integer not null default 0,max_attempts integer not null,
 idempotency_key text,claim_token text,locked_at bigint,locked_by text,
 last_error text,created_at bigint not null,updated_at bigint not null)`;
	await client`create unique index active_key on queue_jobs(idempotency_key) where status in ('claimed','pending')`;
	await client`create table results(id text primary key,answer integer not null)`;
	console.log(
		'PostgreSQL',
		(await client`show server_version`)[0]!.server_version,
		'Bun',
		Bun.version
	);
	await shared();
	await dedicated();
	await recover(false);
	await recover(true);
	const last = await enqueue(9, 1);
	const [claim] = await store.claimDue({
		workerId: 'last',
		limit: 1,
		now: Date.now()
	});
	assert.equal(claim?.id, last);
	assert.equal(
		await store.reapStuck({ leaseMs: 1, now: claim!.lockedAt! + 1 }),
		1
	);
	assert.equal((await store.get!(last))?.status, 'dead');
	assert.equal(
		(await store.claimDue({ workerId: 'again', limit: 1, now: Date.now() }))
			.length,
		0
	);
	console.log('PASS exhausted lease: dead letter, no further claims');
	await outages();
	if (process.argv[3]) {
		const smoke = process.argv[3] === '--smoke';
		await (await import('./exports')).exportsBenchmark(smoke);
		await (await import('./latency')).benchmark(smoke);
	}
} finally {
	for (const child of children) child.kill('SIGKILL');
	await Promise.all([...children].map((child) => child.exited));
	await client.end();
}
