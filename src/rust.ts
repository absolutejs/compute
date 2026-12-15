import { lstatSync, copyFileSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve, extname } from 'node:path';
import { filename } from './native.js';

/** Select a sibling source for a TypeScript native task, even when malformed.
 * A broken source must not silently fall back to a stale prebuilt library. */
export function rustTaskSource(task: string) {
	if (!task.endsWith('.ts')) return;
	const base = task.slice(0, -3);
	const single = base + '.rs';
	const project = base + '.rust';
	const hasFile = lstatSync(single, { throwIfNoEntry: false });
	const folder = lstatSync(project, { throwIfNoEntry: false });
	if (!folder) return hasFile ? single : undefined;
	if (hasFile) throw Error('Choose either ' + single + ' or ' + project);
	if (!folder.isDirectory())
		throw Error('Expected a regular Cargo project directory: ' + project);
	return join(project, 'Cargo.toml');
}

export function cargoManifest(source: string) {
	return basename(source) === 'Cargo.toml';
}

// Include nested modules, build scripts and local crates. Do not walk build
// output or follow links out of the project on the polling path.
export function rustInputs(source: string) {
	// A shared .types.rs file can be included by several sibling task crates.
	// A directory stamp also detects deletion and creation after a failed build.
	const cargo = cargoManifest(source);
	const siblings = cargo ? dirname(dirname(source)) : dirname(source);
	const shared = readdirSync(siblings, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith('.types.rs'))
		.map((entry) => join(siblings, entry.name));
	if (!cargo) return [source, ...shared.sort()];
	const files: string[] = [];
	function collect(dir: string) {
		if (!lstatSync(dir).isDirectory())
			throw Error('Invalid Cargo directory: ' + dir);
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!['target', '.git', 'node_modules'].includes(entry.name))
					collect(path);
			} else if (
				entry.isFile() &&
				(entry.name === 'Cargo.lock' || /\.(rs|toml)$/.test(entry.name))
			)
				files.push(path);
		}
	}
	collect(dirname(source));
	return files.concat(shared).sort();
}

function cargoBuild(
	source: string,
	target: string,
	out: string,
	cache: string
) {
	const dir = dirname(source);
	if (
		!lstatSync(dir).isDirectory() ||
		!lstatSync(source, { throwIfNoEntry: false })?.isFile()
	)
		throw Error('Expected a regular Cargo manifest: ' + source);
	if (!lstatSync(join(dir, 'Cargo.lock'), { throwIfNoEntry: false })?.isFile())
		throw Error(
			'Missing regular Cargo.lock. Run cargo generate-lockfile --manifest-path ' +
				source
		);
	const manifest = Bun.TOML.parse(readFileSync(source, 'utf8')) as {
		lib?: { name?: string };
		package?: { name?: string };
	};
	const name =
		manifest.lib?.name ?? manifest.package?.name?.replaceAll('-', '_');
	if (!name || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name))
		throw Error('Expected a Cargo library package in ' + source);
	if (!Bun.which('cargo')) throw Error('Install Cargo to build ' + source);
	const artifact = join(
		cache,
		target,
		'release',
		(target.includes('windows') ? '' : 'lib') + name + extname(out)
	);
	return {
		cmd: [
			'cargo',
			'rustc',
			'--manifest-path',
			source,
			'--locked',
			'--jobs',
			'1',
			'--release',
			'--lib',
			'--crate-type',
			'cdylib',
			'--target',
			target,
			'--target-dir',
			cache,
			...(target.endsWith('-musl')
				? ['--', '-C', 'target-feature=-crt-static']
				: [])
		],
		finish() {
			if (!lstatSync(artifact, { throwIfNoEntry: false })?.isFile())
				throw Error('Missing Cargo library: ' + artifact);
			copyFileSync(artifact, out);
		}
	};
}

export function rustBuild(
	input: string,
	target: string,
	out: string,
	cache = join(dirname(out), 'target')
) {
	const source = resolve(input);
	filename(target);
	if (cargoManifest(source)) return cargoBuild(source, target, out, cache);
	if (
		!source.endsWith('.rs') ||
		!lstatSync(source, { throwIfNoEntry: false })?.isFile()
	)
		throw Error('Expected a regular Rust task source: ' + source);
	if (!Bun.which('rustc'))
		throw Error('Install rustc to build ' + source + ' for ' + target);
	return {
		cmd: [
			'rustc',
			'--edition=2021',
			'--crate-name',
			'absolute_task',
			'--crate-type',
			'cdylib',
			'-O',
			'-C',
			'panic=abort',
			...(target.endsWith('-musl') ? ['-C', 'target-feature=-crt-static'] : []),
			'--target',
			target,
			source,
			'-o',
			out
		],
		finish: undefined
	};
}
