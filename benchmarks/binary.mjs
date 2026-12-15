// Run after bun run build. Each case gets a fresh Bun parent and one Rust worker.
// The stream generates data on demand and discards processed chunks immediately.
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	symlinkSync,
	rmSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { createPool } from '../dist/index.js';
const MiB = 1024 ** 2;
const [mode, count, dir] = process.argv.slice(2);
if (!mode) {
	const root = resolve(import.meta.dir, '..');
	const work = mkdtempSync(join(tmpdir(), 'compute-bytes-'));
	function run(...args) {
		const child = Bun.spawnSync([process.execPath, ...args], {
			cwd: work,
			stdout: 'inherit',
			stderr: 'inherit'
		});
		assert.equal(child.exitCode, 0);
	}
	try {
		mkdirSync(join(work, 'node_modules/@absolutejs'), { recursive: true });
		symlinkSync(
			root,
			join(work, 'node_modules/@absolutejs/compute'),
			'junction'
		);
		const source = readFileSync(join(root, 'rust/bridge.rs'), 'utf8');
		writeFileSync(
			join(work, 'invert.rs'),
			source.slice(0, source.lastIndexOf('compute_task! {')) +
				`compute_task! {
fn invert(data: &[u8]) -> Vec<u8> { data.iter().map(|x| !x).collect() }
}`
		);
		run(join(root, 'dist/cli.js'), 'bind', 'invert');
		run(join(root, 'dist/cli.js'), 'build', 'invert');
		for (const n of [8, 24]) {
			for (const name of n === 8
				? ['ordinary', 'bounded', 'shared', 'stream']
				: ['bounded', 'shared', 'stream'])
				run(import.meta.path, name, String(n), work);
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
} else {
	const n = Number(count);
	assert.ok([8, 24].includes(n));
	const task = (await import(join(dir, 'invert.ts'))).default;
	const pool = createPool({
		metrics: true,
		sharedMemory: mode === 'shared',
		isolation: 'process',
		maxWorkers: 1,
		workerMiB: 256,
		reserveMiB: 128
	});
	let peak = 0;
	function sample() {
		const rss = pool.metrics().processes?.[0]?.usage?.rssBytes;
		if (rss) peak = Math.max(peak, rss + process.memoryUsage().rss);
	}
	const timer = setInterval(sample, 5);
	try {
		const times = [];
		for (let i = 0; i < 7; i++) {
			const start = performance.now();
			let received = 0;
			function check(data) {
				assert.equal(data[0], 255 - i);
				assert.equal(data.at(-1), 255 - i);
				received += data.length;
				sample();
			}
			if (mode === 'stream') {
				let remaining = n;
				const source = new ReadableStream(
					{
						pull(c) {
							if (!remaining--) {
								c.close();
								return;
							}
							c.enqueue(new Uint8Array(MiB).fill(i));
						}
					},
					{ highWaterMark: 0 }
				);
				for await (const bytes of pool.stream(task, source)) check(bytes);
			} else
				check(
					await pool.run(
						task,
						new Uint8Array(n * MiB).fill(i),
						mode === 'bounded' || mode === 'shared' ? { binaryMiB: n } : {}
					)
				);
			assert.equal(received, n * MiB);
			if (i > 0) times.push(performance.now() - start);
		}
		times.sort((a, b) => a - b);
		const shared = pool.metrics().processes?.[0]?.sharedMemory;
		if (
			mode === 'shared' &&
			(!shared ||
				shared.sentBytes !== 7 * n * MiB ||
				shared.receivedBytes !== 7 * n * MiB)
		) {
			console.log(
				'Shared transfer unavailable or partial. Omitted ' + n + ' MiB result.'
			);
		} else
			console.log(
				JSON.stringify({
					mode,
					MiB: n,
					medianMs: +((times[2] + times[3]) / 2).toFixed(1),
					MiBps: Math.round((n * 6000) / times.reduce((a, b) => a + b)),
					maxExtraTmpfsMiB: mode === 'shared' ? n : 0,
					sampledPeakMiB: peak ? Math.ceil(peak / MiB) : null
				})
			);
	} finally {
		clearInterval(timer);
		await pool.close();
	}
}
