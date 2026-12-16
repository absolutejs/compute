import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { createPool } from '@absolutejs/compute';
const read = (p) => readFileSync(p, 'utf8');
function cli(ok, ...args) {
	const result = Bun.spawnSync(
		[process.execPath, 'run', 'absolute-compute', ...args],
		{ env: { ...process.env } }
	);
	assert.equal(result.success, ok, args.join(' ') + ' ' + result.stderr);
}
cli(true, 'init', 'tasks/images', '--workspace');
cli(true, 'init', 'tasks/other-task', '--workspace');
const manifest = 'tasks/Cargo.toml',
	lock = 'tasks/Cargo.lock';
assert.equal(read(manifest).match(/\[\[example\]\]/g).length, 2);
const snapshot = [read(manifest), read(lock)];
cli(false, 'init', 'tasks/other_task', '--workspace');
cli(true, 'init', 'tasks/old');
const legacy = read('tasks/old.rs') + '\n// keep this\n';
const binding = read('tasks/old.ts');
for (const code of [
	legacy.replace('Edit the task', 'My task'),
	legacy + 'broken'
]) {
	writeFileSync('tasks/old.rs', code);
	cli(false, 'upgrade', 'tasks/old');
	assert.deepEqual([read(manifest), read(lock)], snapshot);
	assert.equal(read('tasks/old.rs'), code);
}
writeFileSync('tasks/old.rs', legacy);
cli(false, 'upgrade', 'tasks/old', '--check');
assert.equal(read('tasks/old.rs'), legacy);
cli(true, 'upgrade', 'tasks/old');
cli(true, 'upgrade', 'tasks/old', '--check');
cli(true, 'upgrade', 'tasks/old');
assert.ok(read('tasks/old.rs').endsWith('// keep this\n'));
assert.equal(read('tasks/old.ts'), binding);
cli(true, 'init', 'solo', '--cargo');
cli(true, 'upgrade', 'solo');
cli(true, 'upgrade', 'solo', '--check');
assert.ok(read('solo.rust/src/lib.rs').includes('absolute_compute::bridge!'));
cli(true, 'init', 'other/old');
writeFileSync('other/Cargo.toml', '[workspace]\n');
cli(false, 'upgrade', 'other/old');
assert.equal(read('other/Cargo.toml'), '[workspace]\n');
assert.ok(!existsSync('other/Cargo.lock'));
// Custom bridges stay local and generated bindings continue to track them.
cli(true, 'init', 'custom/modified');
const modified = read('custom/modified.rs')
	.replace('Edit the task', 'Local bridge')
	.replace('sum::<i64>() as f64', 'sum::<i64>() as f64 + 1.0');
writeFileSync('custom/modified.rs', modified);
cli(false, 'upgrade', 'custom/modified');
cli(false, 'upgrade', 'custom/modified', '--preserve', '--check');
assert.ok(!existsSync('custom/Cargo.toml'));
cli(true, 'upgrade', 'custom/modified', '--preserve');
assert.equal(read('custom/modified.rs'), modified);
cli(true, 'bind', 'custom/modified', '--check');
cli(true, 'init', 'custom/manual');
const manual =
	read('custom/manual.ts').split('\n').slice(1).join('\n') +
	'\n// custom binding\n';
const manualRust = read('custom/manual.rs');
writeFileSync('custom/manual.ts', manual);
cli(false, 'upgrade', 'custom/manual');
cli(true, 'upgrade', 'custom/manual', '--preserve');
cli(true, 'upgrade', 'custom/manual', '--preserve', '--check');
assert.equal(read('custom/manual.ts'), manual);
assert.equal(read('custom/manual.rs'), manualRust);
cli(false, 'bind', 'custom/manual');
cli(true, 'init', 'edited', '--cargo');
const edited = read('edited.ts') + '\n// local edit\n';
const originalRust = read('edited.rust/src/lib.rs');
const before = read('edited.rust/Cargo.toml');
const locked = read('edited.rust/Cargo.lock');
writeFileSync('edited.ts', edited);
cli(false, 'upgrade', 'edited');
writeFileSync('edited.rust/src/lib.rs', originalRust + 'broken');
cli(false, 'upgrade', 'edited', '--preserve');
assert.equal(read('edited.ts'), edited);
assert.equal(read('edited.rust/Cargo.toml'), before);
assert.equal(read('edited.rust/Cargo.lock'), locked);
writeFileSync('edited.rust/src/lib.rs', originalRust);
cli(true, 'upgrade', 'edited', '--fetch', '--preserve');
assert.ok(read('edited.ts').startsWith('// Manually maintained'));
assert.ok(read('edited.ts').endsWith(edited));
cli(false, 'bind', 'edited');
cli(true, 'build', 'edited');
cli(false, 'upgrade', 'edited', '--check', '--fetch');
cli(false, 'upgrade', 'edited', '--preserve', '--preserve');
// A local Git dependency exercises cold caches without relying on a registry.
if (process.platform === 'linux') {
	cli(true, 'init', 'cold', '--cargo');
	mkdirSync('fixture/src', { recursive: true });
	writeFileSync(
		'fixture/Cargo.toml',
		'[package]\nname="fixture"\nversion="0.1.0"\nedition="2021"\n'
	);
	writeFileSync('fixture/src/lib.rs', 'pub fn value()->i32{42}\n');
	function run(...cmd) {
		const result = Bun.spawnSync(cmd, { env: { ...process.env } });
		assert.equal(result.success, true, String(result.stderr));
	}
	run('git', '-C', 'fixture', 'init', '-q');
	run('git', '-C', 'fixture', 'add', 'Cargo.toml', 'src/lib.rs');
	run(
		'git',
		'-C',
		'fixture',
		'-c',
		'user.name=Fixture',
		'-c',
		'user.email=test@example.com',
		'-c',
		'commit.gpgsign=false',
		'commit',
		'-qm',
		'fixture'
	);
	const file = 'cold.rust/Cargo.toml';
	const spec =
		read(file) +
		'\n[dependencies.fixture]\ngit="' +
		new URL('./fixture', import.meta.url).href +
		'"\n';
	writeFileSync(file, spec);
	const home = process.env.CARGO_HOME;
	try {
		process.env.CARGO_HOME = process.cwd() + '/warm-cache';
		run('cargo', 'generate-lockfile', '--manifest-path', file);
		const pins = read('cold.rust/Cargo.lock');
		process.env.CARGO_HOME = process.cwd() + '/cold-cache';
		cli(false, 'upgrade', 'cold');
		assert.equal(read(file), spec);
		assert.equal(read('cold.rust/Cargo.lock'), pins);
		const stale = pins.replace(
			'name = "fixture"\nversion = "0.1.0"',
			'name = "fixture"\nversion = "0.0.1"'
		);
		assert.notEqual(stale, pins);
		writeFileSync('cold.rust/Cargo.lock', stale);
		cli(false, 'upgrade', 'cold', '--fetch');
		assert.equal(read(file), spec);
		assert.equal(read('cold.rust/Cargo.lock'), stale);
		writeFileSync('cold.rust/Cargo.lock', pins);
		process.env.CARGO_HOME = process.cwd() + '/fresh-cache';
		cli(true, 'upgrade', 'cold', '--fetch');
		assert.equal(
			read('cold.rust/Cargo.lock').match(/source = .+/)[0],
			pins.match(/source = .+/)[0]
		);
	} finally {
		if (home === undefined) delete process.env.CARGO_HOME;
		else process.env.CARGO_HOME = home;
	}
}
globalThis[Symbol.for('absolutejs.compute.reload')] = new Set();
const pool = createPool({
	isolation: 'process',
	maxWorkers: 1,
	workerMiB: 64,
	reserveMiB: 96,
	timeoutMs: 45000
});
try {
	for (const task of [
		(await import('./custom/manual.ts')).default,
		(await import('./edited.ts')).default
	])
		assert.equal(await pool.run(task, new Int32Array([42])), 42);
	const changed = (await import('./custom/modified.ts')).default;
	assert.equal(await pool.run(changed, new Int32Array([42])), 43);
	const a = (await import('./tasks/images.ts')).default;
	const b = (await import('./tasks/other-task.ts')).default;
	const call = (task) => pool.run(task, new Int32Array([40, 2]));
	assert.equal(await call(a), 42);
	assert.equal(await call(b), 42);
	const helper = 'tasks/shared.rs';
	writeFileSync(
		helper,
		read(helper)
			.replace('values.iter()', '1i64 + values.iter()')
			.replace('.sum()', '.sum::<i64>()')
	);
	for (let i = 0; i < 350; i++) {
		if ((await call(a)) === 43 && (await call(b)) === 43) break;
		await Bun.sleep(80);
	}
	assert.equal(await call(a), 43);
	assert.equal(await call(b), 43);
} finally {
	await pool.close();
}
console.log('Workspace upgrade and reload passed');
