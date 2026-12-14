import assert from 'node:assert/strict';
import { join } from 'node:path';
import { connect, root } from './store';

// A driver can throw outside the query promise when a transaction loses
// its socket. Keep the supervisor independent of that failure.
const closed = Promise.withResolvers<void>();
const { client, store } = connect(1, () => closed.resolve());
const phase = process.argv[3]!;
const [row] = await client`select pg_backend_pid() as pid`;
await Bun.write(join(root, phase + '.pid'), String(row!.pid));
setTimeout(() => process.exit(43), 5000);
if (phase === 'claim') {
	const blocker = connect(1);
	const claim = () =>
		store.claimDue({ workerId: 'reconnect', limit: 1, now: Date.now() });
	await blocker.client.begin(async (tx) => {
		await tx`lock table queue_jobs in access exclusive mode`;
		await assert.rejects(claim);
	});
	await blocker.client.end();
	// postgres.js can surface the original backend termination again on
	// reconnect. Only retry a read probe, never replay an ambiguous write.
	await closed.promise;
	for (let i = 0; ; i++) {
		try {
			const [newSession] = await client`select pg_backend_pid() as pid`;
			assert.notEqual(newSession!.pid, row!.pid);
			break;
		} catch (error) {
			if (i >= 2 || (error as { code?: string }).code !== '57P01') throw error;
			await Bun.sleep(100);
		}
	}
	const [job] = await claim();
	assert.equal(job?.id, process.argv[4]);
	assert.equal(job!.attempts, 0);
	assert.equal(await store.completeClaim!(job!.id, job!.claimToken!), true);
	await client.end();
	process.exit(0);
}
try {
	if (phase === 'rollback') {
		// Resume a transaction callback after postgres.js has handled socket close.
		// This isolates late rollback from Queue, Drizzle and Compute.
		await client.begin(async (tx) => {
			await tx`insert into results(id,answer) values (${process.argv[4]!},42)`;
			await closed.promise;
			console.error('rollback after close');
			throw Error('application abort');
		});
	} else
		await client`insert into results(id,answer) values (${process.argv[4]!},42) returning pg_sleep(30)`;
} catch {
	// Give any deferred driver writes time to settle.
	await Bun.sleep(200);
	process.exit(42);
}
throw Error('Interrupted operation unexpectedly committed');
