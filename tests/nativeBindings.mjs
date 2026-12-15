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
	change(
		'fn reverse(mut_data: Vec<u8>) -> Vec<u8> { mut_data.into_iter().rev().collect() }'
	);
	await until(() => read().includes('Output = Uint8Array'));
	const large = new Uint8Array(17 * 1024 ** 2);
	large[0] = 24;
	large[large.length - 1] = 42;
	await assert.rejects(
		pool.run(threshold, large.subarray(0, 1024 ** 2 + 1), { binaryMiB: 1 }),
		/binaryMiB/
	);
	const reversed = await pool.run(threshold, large, { binaryMiB: 17 });
	assert.equal(reversed.length, large.length);
	assert.equal(reversed[0], 42);
	assert.equal(reversed.at(-1), 24);
	await assert.rejects(
		pool.run(threshold, large, { binaryMiB: 16 }),
		/binaryMiB/
	);
	const first = await call(new Uint8Array([8, 1, 2, 3]).subarray(1));
	assert.deepEqual(await call(new Uint8Array()), new Uint8Array());
	assert.deepEqual(first, new Uint8Array([3, 2, 1]));
	change('fn echo(text: &str) -> String { text.to_owned() }');
	await until(() => read().includes('Output = string'));
	for (const text of ['', '\uFEFF☃\0🧪']) assert.equal(await call(text), text);
	change('fn big(n: u32) -> Vec<u8> { vec![42;n as usize] }');
	await until(() => read().includes('Input = number'));
	await assert.rejects(call(16777216), /oversized/);
	assert.deepEqual(await call(1), new Uint8Array([42]));
	writeFileSync(
		'status.types.rs',
		'compute_types! { StatusTypes; enum Status { Ready, Failed(String) } }'
	);
	writeFileSync(
		'threshold.rs',
		bridge +
			'include!("status.types.rs"); compute_task! { use StatusTypes; fn check() -> Result<(), Status> { Err(Status::Ready) } }'
	);
	await until(() => read().includes("kind: 'Ready'"));
	assert.deepEqual(await call(undefined), {
		ok: false,
		error: { kind: 'Ready' }
	});
	writeFileSync(
		'status.types.rs',
		'compute_types! { StatusTypes; enum Status { Added, Ready, Failed(String) } }'
	);
	await until(() => read().includes("kind: 'Added'"));
	assert.deepEqual(await call(undefined), {
		ok: false,
		error: { kind: 'Ready' }
	});
	change('fn unit() -> Result<(), String> { Ok(()) }');
	await until(() => read().includes('error: string'));
	assert.deepEqual(await call(undefined), { ok: true, value: null });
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
