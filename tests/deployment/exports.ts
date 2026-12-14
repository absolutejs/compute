import assert from 'node:assert/strict';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { createPool } from '../../src';
import task from './exportTask';

const compress = promisify(gzip);
export async function exportsBenchmark(smoke: boolean) {
	const pool = createPool({ maxWorkers: 1 });
	const orders = smoke ? 200 : 10000;
	const data = JSON.stringify(
		Array.from({ length: orders }, (_, i) => ({
			region: 'r' + (i % 23),
			paid: i % 7 !== 0,
			cents: (i * 7919) % 100000,
			orderId: i
		}))
	);
	const expected = task.execute({ data, mode: 'typescript' });
	const methods = {
		inlineTS: () => task.execute({ data, mode: 'typescript' }),
		workerTS: () => pool.run(task, { data, mode: 'typescript' }),
		workerSQLite: () => pool.run(task, { data, mode: 'sqlite' }),
		workerGzip: () => pool.run(task, { data, mode: 'gzip' }),
		asyncGzip: () => compress(data, { level: 6 })
	};
	const names = Object.keys(methods) as (keyof typeof methods)[];
	const results = new Map(names.map((name) => [name, [] as number[]]));
	try {
		for (let round = 0; round < (smoke ? 2 : 33); round++) {
			for (const name of names) {
				const start = performance.now();
				const value = await methods[name]();
				const elapsed = performance.now() - start;
				if (name.endsWith('Gzip')) {
					assert.ok(value instanceof Uint8Array);
					assert.equal(new TextDecoder().decode(Bun.gunzipSync(value)), data);
				} else assert.deepEqual(value, expected);
				if (round >= (smoke ? 1 : 3)) results.get(name)!.push(elapsed);
			}
			names.push(names.shift()!);
		}
		for (const [method, times] of results) {
			times.sort((a, b) => a - b);
			const at = (p: number) =>
				Number(times[Math.ceil(times.length * p) - 1]!.toFixed(3));
			console.log(
				'EXPORT ' +
					JSON.stringify({
						method,
						orders,
						bytes: data.length,
						n: times.length,
						p50: at(0.5),
						p95: at(0.95)
					})
			);
		}
	} finally {
		await pool.close();
	}
}
