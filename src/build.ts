import { rustCommand } from './rust.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { filename, hostTarget, verifyNativeLibrary } from './native.js';

/** Compile one dependency-free cdylib without changing the source directory. */
export function buildRustTask(input: string, target = hostTarget()) {
	const source = resolve(input);
	const file = filename(target);
	const staging = mkdtempSync(join(tmpdir(), 'absolute-rust-'));
	try {
		const out = join(staging, file);
		const build = Bun.spawnSync(rustCommand(source, target, out), {
			stdout: 'inherit',
			stderr: 'inherit'
		});
		if (!build.success)
			throw Error(
				'Rust build failed for ' +
					source +
					' on ' +
					target +
					'. Check rustc, the installed target and the target linker.'
			);
		verifyNativeLibrary(out, target);
		return { file, bytes: readFileSync(out) };
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}
