import { join, relative, dirname, basename, sep } from 'node:path';
import {
	readFileSync,
	writeFileSync,
	lstatSync,
	renameSync,
	unlinkSync,
	rmSync
} from 'node:fs';
import { generatedTask, planBinding } from './bindings.js';
import { rustTaskSource, compileRust } from './compileRust.js';
import { cargoManifest, workspaceManifest } from './rust.js';

// Hash only the generated portion. Everything after it belongs to the user.
const bridges = new Set([
	'0221c33cad69126c08a0fc182d36de236ef6e50afc730136d829e1282e6b6f73',
	'288ce1e90179d46117d724816bdff38cd60a4b51ada71a43eb5e4bfbaae1ad1d',
	'6fcb105d07afc4200350c707256be48807f36c563733b47d59bffc6c05df87d0',
	'945ff0e8c91497b57cd9c33ef7ffeb51bb17c2871c4cb042155cb69a74ddeefc',
	'8f1a96a12f9b89d1debc78c508bfb8fee3f94d995772c3c102ddbaa4dfde0c0b'
]);
function migrate(code: string) {
	const match =
		/^\/\/ Edit the task at the end\.[^\n]*\n[\s\S]*?^macro_rules! compute_task \{\r?\n[\s\S]*?^\}\r?\n\r?\n/m.exec(
			code
		);
	if (
		!match ||
		!bridges.has(Bun.SHA256.hash(match[0].replaceAll('\r\n', '\n'), 'hex'))
	)
		throw Error(
			'Unknown or edited Rust bridge. Refusing to overwrite local code.'
		);
	const newline = match[0].includes('\r\n') ? '\r\n' : '\n';
	return code.replace(
		match[0],
		'absolute_compute::bridge!();' + newline + newline
	);
}
function read(path: string) {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return;
	if (!stat.isFile() || stat.nlink !== 1)
		throw Error('Expected a regular, unlinked file: ' + path);
	return readFileSync(path, 'utf8');
}
function replace(path: string, old: string | undefined, text: string) {
	if (old === undefined) {
		writeFileSync(path, text, { flag: 'wx' });
		return;
	}
	const temp = path + '.' + crypto.randomUUID() + '.tmp';
	try {
		writeFileSync(temp, text, { flag: 'wx', mode: lstatSync(path).mode });
		if (read(path) !== old) throw Error('Concurrent edit: ' + path);
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}
function dependency(dir: string) {
	for (let cursor = dir; ; cursor = dirname(cursor)) {
		const root = join(cursor, 'node_modules', '@absolutejs', 'compute', 'rust');
		if (
			lstatSync(join(root, 'Cargo.toml'), { throwIfNoEntry: false })?.isFile()
		)
			return JSON.stringify(relative(dir, root).split(sep).join('/'));
		if (dirname(cursor) === cursor)
			throw Error('Install @absolutejs/compute in the project first');
	}
}
function lockCurrent(text: string | undefined) {
	const data = text
		? (Bun.TOML.parse(text) as {
				package?: { name: string; version: string }[];
			})
		: undefined;
	const crate = Bun.TOML.parse(
		readFileSync(new URL('../rust/Cargo.toml', import.meta.url), 'utf8')
	) as { package: { version: string } };
	return data?.package?.some(
		(p) => p.name === 'absolute-compute' && p.version === crate.package.version
	);
}
const helper = `pub fn total(values: &[i32]) -> i64 {
    values.iter().map(|&v| i64::from(v)).sum()
}
`;
const sample = `use absolute_compute::task;

#[task]
pub fn sum(values: &[i32]) -> f64 {
    compute_shared::total(values) as f64
}
`;
function workspace(dep: string) {
	return `[workspace]
resolver = "2"

[package]
name = "compute-shared"
version = "0.1.0"
publish = false
edition = "2021"
autoexamples = false

[package.metadata.absolute-compute]
format = 1

[lib]
path = "shared.rs"

[profile.release]
panic = "abort"

[dependencies]
absolute-compute = { path = ${dep} }
`;
}
export function configure(base: string, init: boolean, check: boolean) {
	const task = base + '.ts';
	const existing = init ? undefined : rustTaskSource(task);
	if (!init && (!existing || !generatedTask(task)))
		throw Error('Expected a generated native task');
	const cargo = !!existing && cargoManifest(existing);
	const source = cargo
		? join(dirname(existing!), 'src', 'lib.rs')
		: base + '.rs';
	const dir = cargo ? dirname(existing!) : dirname(base);
	const manifest = join(dir, 'Cargo.toml'),
		lock = join(dir, 'Cargo.lock'),
		shared = join(dir, 'shared.rs');
	const name = basename(base);
	if (!cargo && name === 'shared')
		throw Error('shared.rs is reserved for workspace helpers');
	const original = read(manifest),
		previous = read(lock),
		code = read(source);
	if (!init && code === undefined) throw Error('Missing Rust source');
	const config = original
		? (Bun.TOML.parse(original) as {
				package?: { metadata?: { 'absolute-compute'?: { format: number } } };
				example?: { name: string }[];
				dependencies?: { 'absolute-compute'?: { path: string } };
			})
		: undefined;
	const managed = config?.package?.metadata?.['absolute-compute']?.format === 1;
	if (!cargo && original !== undefined && !managed)
		throw Error('Refusing to modify an unrelated Cargo.toml');
	if (!original && previous !== undefined)
		throw Error('Refusing to replace an existing Cargo.lock');
	const dep = dependency(dir);
	const member = cargo
		? !!config?.dependencies?.['absolute-compute']?.path
		: !!workspaceManifest(source);
	if (
		!cargo &&
		!member &&
		config?.example?.some(
			(e) => e.name.replaceAll('-', '_') === name.replaceAll('-', '_')
		)
	)
		throw Error('Conflicting Cargo example name');
	if (member && lockCurrent(previous)) {
		if (init) throw Error('Task already registered');
		if (check) console.log('Current ' + source);
		else console.log('Already current ' + source);
		return;
	}
	if (check) throw Error('Upgrade required: absolute-compute upgrade ' + base);
	if (init && code !== undefined) throw Error('Task already exists');
	const changes = new Map<string, string>();
	if (!member) {
		changes.set(source, init ? sample : migrate(code!));
		if (cargo) {
			if (!original || !previous || /absolute[-_]compute\s*=/.test(original))
				throw Error('Expected a locked standalone Cargo scaffold');
			changes.set(
				manifest,
				original + '\n[dependencies.absolute-compute]\npath = ' + dep + '\n'
			);
		} else {
			if (original === undefined) {
				if (read(shared) !== undefined)
					throw Error('Refusing to overwrite ' + shared);
				changes.set(shared, helper);
			}
			changes.set(
				manifest,
				(original ?? workspace(dep)) +
					`
[[example]]
name = "${name}"
path = "${name}.rs"
crate-type = ["cdylib"]
`
			);
		}
	}
	const undo: Array<() => void> = [];
	try {
		for (const [path, next] of changes) {
			const before =
				path === source ? code : path === manifest ? original : undefined;
			replace(path, before, next);
			undo.push(() => {
				if (read(path) === next) {
					if (before === undefined) unlinkSync(path);
					else replace(path, next, before);
				}
			});
		}
		if (read(lock) !== previous) throw Error('Concurrent lockfile change');
		const metadata = Bun.spawnSync(
			[
				'cargo',
				'metadata',
				'--offline',
				'--format-version',
				'1',
				'--manifest-path',
				manifest
			],
			{ stdout: 'ignore', stderr: 'inherit' }
		);
		const updated = read(lock);
		if (updated !== previous && updated !== undefined)
			undo.push(() => {
				if (read(lock) === updated) {
					if (previous === undefined) unlinkSync(lock);
					else replace(lock, updated, previous);
				}
			});
		if (!metadata.success || !lockCurrent(updated))
			throw Error('Could not resolve the installed bridge offline');
		if (previous && previous !== updated) {
			const pins = (text: string) =>
				(
					Bun.TOML.parse(text) as {
						package: {
							name: string;
							version: string;
							source?: string;
							checksum?: string;
						}[];
					}
				).package
					.filter((p) => p.name !== 'absolute-compute')
					.map(({ name, version, source, checksum }) =>
						JSON.stringify([name, version, source, checksum])
					)
					.sort();
			if (JSON.stringify(pins(previous)) !== JSON.stringify(pins(updated!)))
				throw Error('Refusing to change unrelated Cargo dependencies');
		}
		const result = compileRust(existing ?? source);
		const plan = planBinding(task, result.bytes, init);
		plan?.write();
		console.log((init ? 'Created ' : 'Upgraded ') + source);
	} catch (error) {
		for (const rollback of undo.reverse()) rollback();
		throw error;
	}
}
