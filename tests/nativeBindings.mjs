// Installed CLI, real rustc, real IPC. No dependency on an ABI parser or
// the build host being able to execute the target to generate types.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { createPool } from '@absolutejs/compute';
import { buildRustTask } from '@absolutejs/compute/build';
import threshold from './threshold.ts';

const read = () => readFileSync('threshold.ts', 'utf8');
const original = read();
const rust = readFileSync('threshold.rs', 'utf8');
const bridge = rust.slice(0, rust.lastIndexOf('compute_task! {'));
const change = (fn) =>
	writeFileSync('threshold.rs', bridge + 'compute_task! { ' + fn + ' }\n');
function cli(command, expected, ...flags) {
	const proc = Bun.spawnSync([
		process.execPath,
		'run',
		'absolute-compute',
		command,
		'threshold',
		...flags
	]);
	const error = proc.stderr.toString();
	if (expected) {
		assert.notEqual(proc.exitCode, 0, error);
		assert.match(error, expected);
	} else assert.equal(proc.exitCode, 0, error);
}
const mixed =
	'fn qualifies(values: &[u16], min: u32, enabled: bool) -> bool { enabled && values.iter().map(|v| *v as u32).sum::<u32>() >= min }';
change(mixed);
cli('bind', /Stale Rust binding/, '--check');
assert.throws(() => buildRustTask('threshold.rs'), /Stale Rust binding/);
assert.equal(read(), original);
writeFileSync('threshold.ts', original + '// local changes\n');
cli('bind', /edited generated binding/);
assert.equal(read(), original + '// local changes\n');
writeFileSync('threshold.ts', '// hand-written');
cli('bind', /hand-written/);
assert.equal(read(), '// hand-written');
unlinkSync('threshold.ts');
cli('bind');
const generated = read();
assert.match(generated, /values: Uint16Array; min: number; enabled: boolean/);
assert.match(generated, /Output = boolean/);
cli('bind', null, '--check');
cli('build');
cli('check');

globalThis[Symbol.for('absolutejs.compute.reload')] = new Set();
const pool = createPool({
	isolation: 'process',
	maxWorkers: 1,
	workerMiB: 64,
	reserveMiB: 96,
	timeoutMs: 45000
});
const call = (input) => pool.run(threshold, input);
const input = { values: new Uint16Array([20, 22]), min: 42, enabled: true };
async function until(fn) {
	for (let i = 0; i < 300; i++) {
		if (fn()) return;
		await Bun.sleep(70);
	}
	throw Error('Timed out waiting for ' + fn);
}
const errors = [];
const report = console.error;
console.error = (...args) => {
	errors.push(args.join(' '));
	report(...args);
};
try {
	assert.equal(await call(input), true);
	assert.equal(await call({ ...input, enabled: false }), false);
	assert.equal(
		await call({ ...input, values: new Uint16Array(), min: 0 }),
		true
	);
	await assert.rejects(call({ ...input, min: -1 }), /u32/);
	await assert.rejects(call({ ...input, min: 2 ** 32 }), /u32/);
	await assert.rejects(call({ ...input, enabled: 1 }), /bool/);
	await assert.rejects(
		call({ ...input, values: new Int16Array([42]) }),
		/Uint16Array/
	);
	change('fn invalid(n: usize) -> usize { n }');
	await until(() =>
		errors.some((e) => e.includes('Unsupported Rust binding type'))
	);
	assert.equal(read(), generated);
	assert.equal(await call(input), true);
	change('fn increment(value: u64) -> u64 { value + 1 }');
	await until(() => read().includes('Output = bigint'));
	assert.equal(await call(9007199254740993n), 9007199254740994n);
	await assert.rejects(call(42), /u64/);
	cli('check', /Stale Rust binding/);
	change('fn answer() -> i32 { 42 }');
	await until(() => read().includes('Input = void'));
	assert.equal(await call(undefined), 42);
	change(mixed);
	await until(() => read() === generated);
	assert.equal(await call(input), true);
	console.log(
		'Generated bindings, stale checks, input validation and live ABI changes passed'
	);
} finally {
	console.error = report;
	await pool.close();
}
