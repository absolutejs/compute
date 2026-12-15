// Executed in an installed, disposable project without a prebuilt library.
import assert from 'node:assert/strict';
import {
	existsSync,
	readFileSync,
	writeFileSync,
	renameSync,
	unlinkSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { readdirSync } from 'node:fs';
import { createPool } from '@absolutejs/compute';
import total, { checkNativeBinding } from './total.ts';
assert.throws(() => checkNativeBinding(), /requires createPool/);
const wrapper = readFileSync('total.ts', 'utf8');
writeFileSync(
	'total.ts',
	wrapper
		.slice(wrapper.indexOf('\n') + 1)
		.replace(
			'load().close();',
			`
 if (await Bun.file('gate').exists()) {
 await Bun.write('checking','1');
 while(await Bun.file('gate').exists())await Bun.sleep(10);
 }
 load().close();`
		)
		.replace('processOnly(() =>', 'processOnly(async () =>')
);
const libraries = () =>
	readdirSync(tmpdir())
		.filter((name) => name.startsWith('absolute-rust-dev-'))
		.sort();
const baseline = libraries();
const hooks = new Set();
globalThis[Symbol.for('absolutejs.compute.reload')] = hooks;
const original = readFileSync('total.rs', 'utf8');
const source = original.replace(
	'values.iter()',
	`
 if values[0]==40 {
 std::fs::write("entered","").unwrap();
 while !std::path::Path::new("resume").exists(){ std::thread::sleep(std::time::Duration::from_millis(10)); }
 }
 values.iter()`
);
const pool = () =>
	createPool({
		isolation: 'process',
		maxWorkers: 1,
		workerMiB: 64,
		reserveMiB: 96,
		timeoutMs: 45000
	});
const one = pool(),
	two = pool();
const call = (p, n = 42) => p.run(total, new Int32Array([n]));
const errors = [];
const report = console.error;
console.error = (...args) => {
	errors.push(args.join(' '));
	report(...args);
};
async function until(condition) {
	for (let i = 0; i < 300; i++) {
		if (await condition()) return;
		await Bun.sleep(50);
	}
	throw Error('Timed out waiting for ' + condition);
}
try {
	writeFileSync('total.rs', 'broken');
	await assert.rejects(call(one), /Rust build failed/);
	writeFileSync('total.rs', source);
	await until(async () => (await call(one).catch(() => null)) === 42);
	assert.equal(await call(two), 42);
	writeFileSync('total.rs', 'broken again');
	await until(() => errors.length === 2);
	assert.equal(await call(one), 42);
	writeFileSync('total.rs', source.replace('fn sum', 'fn renamed'));
	await until(() =>
		errors.some((e) => e.includes('Native binding check failed'))
	);
	assert.equal(await call(two), 42);
	unlinkSync('total.rs');
	await until(() => errors.some((e) => e.includes('Missing Rust source')));
	assert.equal(await call(one), 42);
	const active = call(one, 40);
	await until(() => existsSync('entered'));
	const queued = call(one);
	writeFileSync('gate', '1');
	writeFileSync('total.rs', source.replace('as f64', 'as f64 + 99.0'));
	await until(() => existsSync('checking'));
	assert.equal(await call(two), 42);
	for (let n = 1; n <= 6; n++) {
		writeFileSync('save.tmp', source.replace('as f64', 'as f64 + ' + n + '.0'));
		renameSync('save.tmp', 'total.rs');
	}
	unlinkSync('gate');
	await until(async () => {
		const value = await call(two);
		assert.ok(value === 42 || value === 48, 'stale build was published');
		return value === 48;
	});
	await two.close();
	writeFileSync('resume', '');
	assert.deepEqual(await Promise.all([active, queued]), [40, 48]);
	assert.equal(await call(one), 48);
	assert.ok(!existsSync('total.native'));
	console.log('Shared Rust reload, recovery, active and queued calls passed');
} finally {
	writeFileSync('total.ts', wrapper);
	console.error = report;
	await Promise.all([one.close(), two.close()]);
	assert.equal(hooks.size, 0);
	assert.deepEqual(libraries(), baseline);
	writeFileSync('total.rs', original);
}
