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
	} else if (phase === 'claim')
		await store.claimDue({ workerId: 'lost', limit: 1, now: Date.now() });
	else
		await client`insert into results(id,answer) values (${process.argv[4]!},42) returning pg_sleep(30)`;
} catch {
	// Give any deferred driver writes time to settle.
	await Bun.sleep(200);
	process.exit(42);
}
throw Error('Interrupted operation unexpectedly committed');
