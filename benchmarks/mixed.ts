import { pbkdf2 } from 'node:crypto';
import { promisify } from 'node:util';
import { createPool } from '../src/index';
import hash from './hash';

const native = promisify(pbkdf2);
const pool = createPool({ maxWorkers: 1 });
const id = '42';
const expected = hash.execute(id);
async function measure(mode: string, run: () => Promise<string> | string) {
	for (let i = 0; i < 4; i++)
		if ((await run()) !== expected) throw Error('unexpected digest');
	const delays: number[] = [];
	const start = performance.now();
	let prev = start;
	const timer = setInterval(() => {
		const now = performance.now();
		delays.push(now - prev);
		prev = now;
	}, 2);
	let jobs = 0;
	try {
		while (performance.now() - start < 1500) {
			if ((await run()) !== expected) throw Error('unexpected digest');
			jobs++;
			await Bun.sleep(0);
		}
	} finally {
		clearInterval(timer);
	}
	const elapsed = performance.now() - start;
	delays.sort((a, b) => a - b);
	console.log({
		mode,
		jobsPerSecond: Math.round((jobs * 1000) / elapsed),
		p95TimerIntervalMs: delays[Math.floor(delays.length * 0.95)],
		samples: delays.length
	});
}
try {
	await measure('inline', () => hash.execute(id));
	await measure('compute', () => pool.run(hash, id));
	await measure('async', async () =>
		(await native(id, 'benchmark', 80000, 32, 'sha256')).toString('hex')
	);
} finally {
	await pool.close();
}
