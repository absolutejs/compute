// This fixture runs against the installed package on all native CI hosts.
import assert from 'node:assert/strict';
import {
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
	unlinkSync,
	renameSync,
	readdirSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createPool } from '@absolutejs/compute';
import { buildRustTask, rustTaskSource } from '@absolutejs/compute/build';
import task from './cargoSum.ts';

const root = 'cargoSum.rust/';
const manifest = rustTaskSource('cargoSum.ts');
assert.ok(manifest);
const read = (path) => readFileSync(root + path, 'utf8');
const put = (path, data) => writeFileSync(root + path, data);
const original = read('Cargo.lock');
buildRustTask(manifest);
assert.equal(read('Cargo.lock'), original);
writeFileSync('cargoSum.rs', '');
assert.throws(() => rustTaskSource('cargoSum.ts'), /Choose either/);
unlinkSync('cargoSum.rs');
const project = read('Cargo.toml');
put('Cargo.toml', project + 'offset = { path = "offset" }\n');
mkdirSync(root + 'offset/src', { recursive: true });
put(
	'offset/Cargo.toml',
	'[package]\nname="offset"\nversion="0.1.0"\nedition="2021"\n'
);
const helper = 'offset/src/lib.rs';
const zero = 'pub fn extra() -> f64 { 0 as f64 }';
put(helper, zero);
put(
	'src/lib.rs',
	readFileSync('total.rs', 'utf8').replace('as f64', 'as f64 + offset::extra()')
);
assert.throws(() => buildRustTask(manifest), /Rust build failed/);
assert.equal(read('Cargo.lock'), original);
unlinkSync(root + 'Cargo.lock');
assert.throws(() => buildRustTask(manifest), /Cargo.lock/);
assert.equal(
	Bun.spawnSync(
		['cargo', 'generate-lockfile', '--offline', '--manifest-path', manifest],
		{ stderr: 'inherit' }
	).exitCode,
	0
);
const lock = read('Cargo.lock');
const before = readdirSync(tmpdir()).filter((x) =>
	x.startsWith('absolute-rust-dev-')
);
globalThis[Symbol.for('absolutejs.compute.reload')] = new Set();
const pool = createPool({
	isolation: 'process',
	maxWorkers: 1,
	workerMiB: 64,
	reserveMiB: 96,
	timeoutMs: 45000
});
const call = () => pool.run(task, new Int32Array([40, 2]));
async function until(fn) {
	for (let i = 0; i < 300; i++) {
		if (await fn()) return;
		await Bun.sleep(80);
	}
	throw Error('Cargo reload timed out: ' + fn);
}
const errors = [];
const report = console.error;
console.error = (...args) => {
	errors.push(args.join(' '));
	report(...args);
};
try {
	assert.equal(await call(), 42);
	put(helper, 'broken');
	await until(() => errors.some((e) => e.includes('Rust build failed')));
	assert.equal(await call(), 42);
	put('new.tmp', zero.replace('0 as', '1 as'));
	renameSync(root + 'new.tmp', root + helper);
	await until(async () => (await call()) === 43);
	unlinkSync(root + 'Cargo.lock');
	await until(() => errors.some((e) => e.includes('Cargo.lock')));
	assert.equal(await call(), 43);
	put('Cargo.lock', lock);
	put(helper, zero);
	await until(async () => (await call()) === 42);
	assert.equal(read('Cargo.lock'), lock);
	assert.ok(!existsSync(root + 'target'));
	assert.ok(!existsSync('cargoSum.native'));
	console.log('Locked Cargo dependency, hot reload and error recovery passed');
} finally {
	console.error = report;
	await pool.close();
	assert.deepEqual(
		readdirSync(tmpdir()).filter((x) => x.startsWith('absolute-rust-dev-')),
		before
	);
}
