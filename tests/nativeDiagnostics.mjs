// Executed only in an installed disposable app. Compare all task files before and after each check.
import assert from 'node:assert/strict';
import {
	readFileSync,
	writeFileSync,
	mkdirSync,
	rmSync,
	readdirSync,
	lstatSync,
	renameSync
} from 'node:fs';
import { join } from 'node:path';
import { filename, hostTarget } from '@absolutejs/compute/native';
const read = (p) => readFileSync(p, 'utf8');
const write = writeFileSync;
const clean = (p) => rmSync(p, { force: true, recursive: true });
const root = 'probe';
mkdirSync(root);
function snapshot(dir) {
	return readdirSync(dir)
		.sort()
		.map((file) => {
			const path = join(dir, file);
			return [
				file,
				lstatSync(path).isDirectory()
					? snapshot(path)
					: Bun.SHA256.hash(readFileSync(path), 'hex')
			];
		});
}
function inspect(args = [], env = {}) {
	const before = snapshot(root);
	const result = Bun.spawnSync(
		[
			process.execPath,
			'node_modules/@absolutejs/doctor/dist/cli.js',
			...args,
			'--json'
		],
		{ env: { ...process.env, ...env } }
	);
	assert.deepEqual(snapshot(root), before);
	assert.ok(result.stdout.length, result.stderr.toString());
	const report = JSON.parse(result.stdout.toString());
	assert.ok(report.checks, JSON.stringify(report));
	assert.equal(report.exitCode, result.exitCode);
	assert.ok(
		!report.checks.some((c) => c.label === 'Diagnostics provider'),
		result.stdout.toString()
	);
	return report;
}
function command(...args) {
	const result = Bun.spawnSync([
		process.execPath,
		'run',
		'absolute-compute',
		...args
	]);
	assert.equal(result.success, true, result.stderr.toString());
}
function finding(report, name, status, pattern) {
	const f = report.checks.find((c) => c.label === 'probe/' + name + '.ts');
	assert.equal(f?.status, status, JSON.stringify(report));
	assert.match(f.detail, pattern);
}
const focused = ['--compute'];
const build = [...focused, '--build'];
try {
	write(
		'probe/plain.ts',
		"import {defineTask} from '@absolutejs/compute';export default defineTask(import.meta.url,()=>42);"
	);
	const noTools = {
		PATH: join(process.cwd(), 'unavailable'),
		Path: join(process.cwd(), 'unavailable')
	};
	const quick = inspect([], noTools).checks;
	assert.ok(
		quick.some(
			(c) => c.id === '@absolutejs/compute/manifest' && c.status === 'ok'
		)
	);
	assert.ok(
		!quick.some((c) => c.id.startsWith('@absolutejs/compute/provider/'))
	);
	assert.equal(
		inspect(focused, noTools).checks.find((c) => c.label === 'Native tasks')
			?.status,
		'skip'
	);
	command('init', 'probe/sum');
	finding(inspect(focused, noTools), 'sum', 'fail', /rustc/);
	const source = read('probe/sum.rs');
	const binding = read('probe/sum.ts');
	write('probe/sum.rs', 'broken');
	finding(inspect(['--all']), 'sum', 'ok', /unchecked/);
	finding(inspect(build), 'sum', 'fail', /build failed/);
	write('probe/sum.rs', source.replace('fn sum', 'fn renamed'));
	finding(inspect(build), 'sum', 'fail', /Stale/);
	write('probe/sum.rs', source);
	write('probe/sum.ts', binding + '// edited\n');
	finding(inspect(focused), 'sum', 'fail', /Edited/);
	write('probe/sum.ts', binding);
	mkdirSync('probe/sum.rust');
	finding(inspect(focused), 'sum', 'fail', /Conflicting/);
	clean('probe/sum.rust');
	command('init', 'probe/one', '--workspace');
	command('init', 'probe/two', '--workspace');
	command('init', 'probe/cargo', '--cargo');
	const valid = inspect(build);
	for (const name of ['one', 'two', 'cargo', 'sum'])
		finding(valid, name, 'ok', /matches/);
	renameSync('probe/Cargo.lock', 'probe/held');
	finding(inspect(focused), 'one', 'fail', /Cargo.lock/);
	renameSync('probe/held', 'probe/Cargo.lock');
	clean('probe/one.rs');
	finding(inspect(focused), 'one', 'fail', /Missing/);
	write('probe/Cargo.toml', '[package.metadata.absolute-compute]\nbroken =');
	clean('probe/cargo.rust/src/lib.rs');
	const broken = inspect(focused);
	assert.ok(
		broken.checks.some(
			(c) => c.label === 'probe/Cargo.toml' && c.status === 'fail'
		)
	);
	finding(broken, 'cargo', 'fail', /library source/);
	clean('probe/Cargo.toml');
	clean('probe/Cargo.lock');
	clean('probe/one.ts');
	clean('probe/two.ts');
	clean('probe/two.rs');
	clean('probe/cargo.rust');
	clean('probe/cargo.ts');
	command('build', 'probe/sum');
	clean('probe/sum.rs');
	finding(inspect(focused, noTools), 'sum', 'ok', /matches/);
	write(
		'probe/sum.ts',
		binding.slice(binding.indexOf('\n') + 1) +
			'\nthrow Error("never import this task");\n'
	);
	finding(inspect(focused), 'sum', 'warn', /unverified/);
	const signature = '@absolutejs/compute:v1|sum|f64|values:&i32;';
	write('probe/sum.abi.json', JSON.stringify({ signature }));
	finding(inspect(focused), 'sum', 'ok', /Declared signature matches/);
	write(
		'probe/sum.abi.json',
		JSON.stringify({ signature: signature.replace('sum', 'other') })
	);
	finding(inspect(focused), 'sum', 'fail', /does not match/);
	write(join('probe/sum.native', filename(hostTarget())), 'bad library');
	finding(inspect(focused), 'sum', 'fail', /header/);
	console.log(
		'Doctor verified task discovery, host headers, signature drift and read-only builds'
	);
} finally {
	clean(root);
}
