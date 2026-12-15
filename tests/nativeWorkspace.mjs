import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createPool } from '@absolutejs/compute';
const read = (p) => readFileSync(p, 'utf8');
function cli(ok, ...args) {
	const result = Bun.spawnSync([
		process.execPath,
		'run',
		'absolute-compute',
		...args
	]);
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
globalThis[Symbol.for('absolutejs.compute.reload')] = new Set();
const pool = createPool({
	isolation: 'process',
	maxWorkers: 1,
	workerMiB: 64,
	reserveMiB: 96,
	timeoutMs: 45000
});
try {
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
