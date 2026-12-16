import type {
	DiagnosticsProvider,
	Finding,
	ProviderContext
} from '@absolutejs/doctor';
import { basename, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import {
	closeSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	readdirSync,
	rmSync
} from 'node:fs';
import {
	bindingKind,
	checkBinding,
	embeddedSignature,
	header,
	parseSignature
} from './bindings.js';
import { compileRust } from './compileRust.js';
import {
	cargoManifest,
	cargoRoot,
	cargoLibrary,
	rustTaskSource
} from './rust.js';
import { filename, hostTarget, verifyNativeLibrary } from './native.js';

const ignored = new Set([
	'node_modules',
	'.git',
	'.absolutejs',
	'.absolute-compute',
	'target',
	'build',
	'dist',
	'coverage'
]);
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const digest = (path: string) => Bun.SHA256.hash(path, 'hex').slice(0, 24);
function prefix(file: string) {
	const fd = openSync(file, 'r');
	try {
		const data = Buffer.alloc(4096);
		return data.toString('utf8', 0, readSync(fd, data, 0, data.length, 0));
	} finally {
		closeSync(fd);
	}
}

// Inspect data only. Do not evaluate task modules, follow links or visit build output.
function discover(root: string) {
	const tasks = new Set<string>();
	const invalid = new Set<string>();
	const dirs = [root];
	let count = 0;
	for (const dir of dirs) {
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name)
		);
		const names = new Set(entries.map((e) => e.name));
		for (const entry of entries) {
			if (++count > 50000 || tasks.size >= 99)
				return { tasks, invalid, incomplete: true };
			const name = entry.name;
			const path = join(dir, name);
			if (entry.isDirectory()) {
				if (
					!ignored.has(name) &&
					!name.endsWith('.native') &&
					!name.endsWith('.rust')
				)
					dirs.push(path);
				continue;
			}
			if (!entry.isFile()) continue;
			if (name === 'Cargo.toml' && stat(path)!.size < 1024 * 1024) {
				const text = readFileSync(path, 'utf8');
				if (text.includes('[package.metadata.absolute-compute]')) {
					try {
						const manifest = Bun.TOML.parse(text) as {
							example?: { name: string; path: string }[];
						};
						for (const item of manifest.example ?? []) {
							if (tasks.size >= 99) return { tasks, invalid, incomplete: true };
							if (
								/^[a-zA-Z][\w-]*$/.test(item.name) &&
								item.path === item.name + '.rs'
							)
								tasks.add(join(dir, item.name + '.ts'));
						}
					} catch {
						tasks.add(path);
						invalid.add(path);
						continue;
					}
				}
			}
			if (!name.endsWith('.ts') || name.endsWith('.d.ts')) continue;
			const stem = name.slice(0, -3);
			const nearby = ['.native', '.rs', '.rust', '.abi.json'].some((suffix) =>
				names.has(stem + suffix)
			);
			const head = prefix(path);
			if (head.startsWith(header)) {
				tasks.add(path);
				continue;
			}
			if (!nearby && !head.includes('@absolutejs/compute/native')) continue;
			if (stat(path)!.size > 2 * 1024 * 1024)
				return { tasks, invalid, incomplete: true };
			const code = readFileSync(path, 'utf8');
			if (
				!code.includes('@absolutejs/compute') ||
				!/\bexport\s+default\s+defineTask\b/.test(code)
			)
				continue;
			try {
				const imports = new Bun.Transpiler({ loader: 'ts' }).scan(code).imports;
				if (
					imports.some((i) => i.path === '@absolutejs/compute/native') &&
					imports.some((i) => i.path === '@absolutejs/compute')
				)
					tasks.add(path);
			} catch {
				tasks.add(path);
				invalid.add(path);
			}
		}
	}
	return { tasks, invalid, incomplete: false };
}

type Result = Pick<Finding, 'status' | 'detail' | 'proposal'>;
const fail = (detail: string): Result => ({ status: 'fail', detail });
function inspect(task: string, ctx: ProviderContext, cache?: string): Result {
	if (!stat(task)?.isFile())
		return fail(
			'Missing regular TypeScript binding. Restore it or run absolute-compute bind.'
		);
	if (stat(task)!.size > 2 * 1024 * 1024)
		return fail('Binding exceeds the 2 MiB inspection limit.');
	const base = task.slice(0, -3);
	const kind = bindingKind(readFileSync(task, 'utf8'));
	if (kind === 'edited')
		return fail(
			'Edited generated binding. Restore the original or review upgrade --preserve.'
		);
	if (stat(base + '.rs') && stat(base + '.rust'))
		return fail('Conflicting Rust sources. Keep either .rs or .rust.');
	const source = rustTaskSource(task);
	const target = hostTarget();
	const folder = base + '.native';
	const library = join(folder, filename(target));
	const sourceDir = source ? cargoRoot(source) : undefined;
	const layout = source
		? sourceDir
			? cargoManifest(source)
				? 'Cargo'
				: 'workspace'
			: 'rustc'
		: 'prebuilt';
	const evidence = layout + ' / ' + target + '. ';
	if (source) {
		if (!stat(source)?.isFile())
			return fail(evidence + 'Missing regular Rust source or Cargo.toml.');
		if (sourceDir) {
			const manifest = join(sourceDir, 'Cargo.toml');
			if (!stat(join(sourceDir, 'Cargo.lock'))?.isFile())
				return fail(
					evidence + 'Missing regular Cargo.lock. Restore the lockfile.'
				);
			try {
				const lock = Bun.TOML.parse(
					readFileSync(join(sourceDir, 'Cargo.lock'), 'utf8')
				) as { package?: unknown[] };
				if (!Array.isArray(lock.package) || !lock.package.length) throw Error();
				const { entry } = cargoLibrary(
					manifest,
					cargoManifest(source) ? undefined : basename(source, '.rs')
				);
				if (cargoManifest(source) && !stat(entry)?.isFile())
					return fail(
						evidence +
							'Missing Cargo library source. Check [lib].path or src/lib.rs.'
					);
			} catch {
				return fail(
					evidence +
						'Invalid Cargo.toml or Cargo.lock. Review the locked project.'
				);
			}
			if (!Bun.which('cargo'))
				return fail(evidence + 'Install Cargo or check PATH.');
		}
		if (!Bun.which('rustc'))
			return fail(evidence + 'Install rustc or check PATH.');
	}
	const contract = base + '.abi.json';
	let expected: string | undefined;
	if (kind === 'manual' && stat(contract)) {
		try {
			if (!stat(contract)?.isFile() || stat(contract)!.size > 16384)
				throw Error();
			const value = JSON.parse(readFileSync(contract, 'utf8'));
			if (typeof value?.signature !== 'string') throw Error();
			parseSignature(task, value.signature);
			expected = value.signature;
		} catch {
			return fail(evidence + 'Invalid manual .abi.json signature.');
		}
	}
	let bytes: Buffer | undefined;
	if (stat(folder) && !stat(folder)?.isDirectory())
		return fail(evidence + 'Expected a regular .native directory.');
	if (stat(library)) {
		try {
			verifyNativeLibrary(library, target);
		} catch {
			return fail(
				evidence + 'Incompatible host library header. Rebuild for this target.'
			);
		}
	} else if (!source)
		return fail(evidence + 'Missing native source or library for this host.');
	if (source && cache) {
		try {
			bytes = compileRust(
				source,
				target,
				join(cache, digest(sourceDir ?? source)),
				true
			).bytes;
		} catch {
			return fail(
				evidence +
					'Offline build failed. Check compiler, linker, target and cached locked dependencies.'
			);
		}
	} else if (
		!source &&
		ctx.scope !== 'quick' &&
		(expected || kind === 'generated')
	) {
		if (stat(library)!.size > 64 * 1024 * 1024)
			return fail(
				evidence + 'Prebuilt library exceeds the 64 MiB inspection limit.'
			);
		bytes = readFileSync(library);
	}
	if (kind === 'manual' && !expected)
		return {
			status: 'warn',
			detail:
				evidence +
				'Manual binding. ABI unverified. Supply a sibling .abi.json signature to compare.'
		};
	if (!bytes)
		return {
			status: 'ok',
			detail:
				evidence +
				(expected
					? 'Manual declaration parsed. '
					: 'Generated binding intact. ') +
				(source
					? 'Signature unchecked. Use --compute --build.'
					: 'Header checked. Use --compute for signature comparison.')
		};
	if (expected) {
		try {
			if (embeddedSignature(bytes) === expected)
				return {
					status: 'ok',
					detail:
						evidence +
						'Declared signature matches. Manual TypeScript calls remain unverified.'
				};
		} catch {}
		return fail(
			evidence + 'Manual signature does not match the library metadata.'
		);
	}
	try {
		checkBinding(task, bytes);
	} catch {
		return {
			...fail(
				evidence +
					'Stale or missing Compute signature. Review the Rust task and run absolute-compute bind.'
			),
			proposal: {
				id: 'bind',
				summary: 'Review and regenerate this task binding.'
			}
		};
	}
	return {
		status: 'ok',
		detail: evidence + 'Generated binding matches the library signature.'
	};
}

const diagnostics: DiagnosticsProvider = {
	contract: 1,
	check(ctx) {
		const output: Finding[] = [];
		let cache: string | undefined;
		try {
			const { tasks, invalid, incomplete } = discover(ctx.root);
			if (incomplete)
				output.push({
					id: 'scan-limit',
					label: 'Native discovery',
					...fail(
						'Scan incomplete. Run Doctor from a smaller project directory.'
					)
				});
			if (ctx.capabilities.includes('build') && tasks.size)
				cache = mkdtempSync(join(tmpdir(), 'compute-doctor-'));
			for (const task of tasks) {
				if (ctx.signal.aborted) throw Error();
				const path = relative(ctx.root, task).split(sep).join('/');
				let result: Result;
				try {
					result = invalid.has(task)
						? fail(
								'Cannot parse native workspace or binding. Check the file syntax.'
							)
						: inspect(task, ctx, cache);
				} catch {
					result = fail(
						'Cannot inspect this task. Check source, manifest and platform support.'
					);
				}
				output.push({
					id: 'task.' + digest(path),
					label: path
						.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, '?')
						.slice(-110),
					...result
				});
			}
			if (!output.length && ctx.scope !== 'quick')
				output.push({
					id: 'tasks',
					label: 'Native tasks',
					status: 'skip',
					detail: 'No native Compute tasks found.'
				});
			return output;
		} finally {
			if (cache) rmSync(cache, { recursive: true, force: true });
		}
	}
};
export default diagnostics;
