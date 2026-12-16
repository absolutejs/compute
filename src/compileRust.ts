import { rustBuild } from './rust.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { filename, hostTarget, verifyNativeLibrary } from './native.js';

/** Compile a .rs file or locked Cargo.toml into a cdylib without changing the source directory. */
export function compileRust(
	input: string,
	target = hostTarget(),
	cache?: string,
	offline = false
) {
	const source = resolve(input);
	const file = filename(target);
	const staging = mkdtempSync(join(tmpdir(), 'absolute-rust-'));
	try {
		const out = join(staging, file);
		const { cmd, finish } = rustBuild(source, target, out, cache);
		const build = Bun.spawnSync(cmd, {
			...(offline
				? {
						env: {
							...process.env,
							CARGO_NET_OFFLINE: 'true',
							RUSTUP_AUTO_INSTALL: '0'
						}
					}
				: {}),
			stdout: 'inherit',
			stderr: 'inherit'
		});
		if (!build.success)
			throw Error(
				'Rust build failed for ' +
					source +
					' on ' +
					target +
					'. Check Cargo or rustc, the installed target and the target linker.'
			);
		finish?.();
		verifyNativeLibrary(out, target);
		return { file, bytes: readFileSync(out) };
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}
export { rustTaskSource } from './rust.js';
