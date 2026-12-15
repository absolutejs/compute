#!/usr/bin/env bun
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
	filename,
	hostTarget,
	nativeLibrary,
	verifyNativeLibrary
} from './native.js';

const usage =
	'absolute-compute init <task> | build <task> [--target <rust-triple>] | check <task> [--target <rust-triple>]';
const rust = `// The caller passes one contiguous Int32Array. No pointer survives the call.
#[no_mangle]
pub unsafe extern "C" fn sum(ptr: *const i32, len: u32) -> f64 {
    if len == 0 { return 0.0; }
    let values = std::slice::from_raw_parts(ptr, len as usize);
    values.iter().map(|&value| value as i64).sum::<i64>() as f64
}
`;
function taskSource(name: string) {
	return `import { defineTask, processOnly } from '@absolutejs/compute';
import { nativeLibrary } from '@absolutejs/compute/native';
import { dlopen, ptr } from 'bun:ffi';

function load() {
 return dlopen(nativeLibrary(import.meta.dir, '${name}'), {
  sum: { args: ['ptr', 'u32'], returns: 'f64' }
 });
}

let library: ReturnType<typeof load> | undefined;
export default defineTask(import.meta.url, processOnly((values: Int32Array) => {
 if (!(values instanceof Int32Array) || values.length > 1_000_000)
  throw new RangeError('Expected at most one million signed 32-bit integers');
 library ??= load();
 return values.length ? library.symbols.sum(ptr(values), values.length) : 0;
}));
`;
}
function main() {
	const [command, input, ...args] = process.argv.slice(2);
	if (command === '--help') {
		console.log(usage);
		return;
	}
	if (
		!input ||
		!command ||
		!['init', 'build', 'check'].includes(command) ||
		(args.length &&
			(command === 'init' || args.length !== 2 || args[0] !== '--target'))
	)
		throw Error(usage);
	const path = resolve(input.replace(/\.ts$/, ''));
	const dir = dirname(path),
		name = basename(path);
	if (!/^[a-zA-Z][\w-]*$/.test(name))
		throw Error(
			'Use a task name beginning with a letter and containing only letters, digits, _ or -'
		);
	if (command === 'init') {
		for (const suffix of ['.ts', '.rs', '.native'])
			if (lstatSync(path + suffix, { throwIfNoEntry: false }))
				throw Error('Refusing to overwrite ' + path + suffix);
		mkdirSync(dir, { recursive: true });
		writeFileSync(path + '.ts', taskSource(name), { flag: 'wx' });
		writeFileSync(path + '.rs', rust, { flag: 'wx' });
		console.log('Created ' + path + '.ts and ' + path + '.rs');
		console.log(
			'Build with absolute-compute build ' +
				input +
				" and use createPool({ isolation: 'process', maxWorkers: 1 })"
		);
		return;
	}
	const target = args[1] ?? hostTarget();
	const file = filename(target);
	if (command === 'build') {
		if (!existsSync(path + '.ts') || !existsSync(path + '.rs'))
			throw Error('Expected task .ts and .rs files for ' + path);
		const folder = path + '.native';
		const stat = lstatSync(folder, { throwIfNoEntry: false });
		if (stat && !stat.isDirectory())
			throw Error('Invalid native directory: ' + folder);
		const staging = mkdtempSync(join(tmpdir(), 'absolute-rust-'));
		try {
			const out = join(staging, file);
			const build = Bun.spawnSync(
				[
					'rustc',
					'--edition=2021',
					'--crate-name',
					'absolute_task',
					'--crate-type',
					'cdylib',
					'-O',
					'-C',
					'panic=abort',
					...(target.endsWith('-musl')
						? ['-C', 'target-feature=-crt-static']
						: []),
					'--target',
					target,
					path + '.rs',
					'-o',
					out
				],
				{ stdout: 'inherit', stderr: 'inherit' }
			);
			if (!build.success)
				throw Error(
					'Rust build failed for ' +
						target +
						'. Check rustc, the installed target and the target linker.'
				);
			verifyNativeLibrary(out, target);
			mkdirSync(folder, { recursive: true });
			const destination = join(folder, file);
			const temporary = mkdtempSync(join(dir, '.absolute-native-'));
			try {
				const staged = join(temporary, file);
				copyFileSync(out, staged);
				renameSync(staged, destination);
			} finally {
				rmSync(temporary, { recursive: true, force: true });
			}
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	}
	console.log('Verified ' + nativeLibrary(dir, name, target));
}
try {
	main();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
