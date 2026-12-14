import assert from 'node:assert/strict';
import { join } from 'node:path';
import { cpus } from 'node:os';
import { root, waitFor } from './store';
import cpu from './cpu';

const expected = cpu.execute(2000);
const interval = 20;
async function sample(url: string, count: number) {
	const start = performance.now();
	const epoch = Date.now();
	const latency: number[] = [],
		lag: number[] = [];
	let active = 0;
	const requests: Promise<void>[] = [];
	for (let i = 0; i < count; i++) {
		const due = start + i * interval;
		if (performance.now() < due)
			await Bun.sleep(Math.ceil(due - performance.now()));
		lag.push(performance.now() - due);
		assert.ok(++active <= 32, 'generator concurrency cap');
		requests.push(
			fetch(url, { signal: AbortSignal.timeout(2000) }).then(async (r) => {
				assert.equal(r.status, 200);
				assert.equal(await r.text(), expected);
				latency.push(performance.now() - due);
				active--;
			})
		);
	}
	await Promise.all(requests);
	const remaining = start + count * interval - performance.now();
	if (remaining > 0) await Bun.sleep(Math.ceil(remaining));
	return { epoch, latency, lag };
}
function summary(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (p: number) =>
		Number(sorted[Math.ceil(p * sorted.length) - 1]!.toFixed(3));
	return {
		n: sorted.length,
		p50: at(0.5),
		p95: at(0.95),
		p99: at(0.99),
		max: at(1)
	};
}
export async function benchmark(smoke: boolean) {
	const count = smoke ? 15 : 300;
	const modes = ['idle', 'shared', 'reserved', 'dedicated'];
	const rows = [];
	for (let round = 0; round < (smoke ? 1 : modes.length); round++) {
		for (const mode of modes) {
			const roles = mode === 'dedicated' ? ['queue', 'http'] : [mode];
			const path = (role: string, key: string) =>
				join(root, round + role + '.' + key);
			const procs = roles.map((role) =>
				Bun.spawn(
					[
						process.execPath,
						'--no-env-file',
						join(import.meta.dir, 'load.ts'),
						root,
						role,
						round + role
					],
					{ stdout: 'inherit', stderr: 'inherit' }
				)
			);
			try {
				for (const role of roles)
					await waitFor(
						async () =>
							Number(
								(await Bun.file(path(role, 'ready'))
									.text()
									.catch(() => '-1')) || '-1'
							) >= 0,
						'load start'
					);
				const port = await Bun.file(path(roles.at(-1)!, 'ready')).text();
				const url = 'http://127.0.0.1:' + port + '/work';
				await sample(url, smoke ? 5 : 35);
				const { epoch, latency, lag } = await sample(url, count);
				for (const role of roles) await Bun.write(path(role, 'stop'), '1');
				for (const proc of procs) assert.equal(await proc.exited, 0);
				const times: number[] =
					mode === 'idle'
						? []
						: await Bun.file(path(roles[0]!, 'times')).json();
				const chunks = times.filter(
					(t) => t >= epoch && t < epoch + count * interval
				).length;
				if (mode !== 'idle') assert.ok(chunks > 0);
				const row = {
					round,
					mode,
					ms: summary(latency),
					lagMs: summary(lag),
					chunks
				};
				rows.push(row);
				console.log('BENCH ' + JSON.stringify(row));
			} finally {
				for (const proc of procs) if (proc.exitCode === null) proc.kill();
				await Promise.all(procs.map((p) => p.exited));
			}
		}
		modes.push(modes.shift()!);
	}
	console.log(
		'HOST ' +
			JSON.stringify({
				cpu: cpus()[0]?.model,
				threads: cpus().length,
				bun: Bun.version,
				interval,
				blocks: rows.length
			})
	);
}
