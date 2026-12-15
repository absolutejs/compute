import { basename, dirname, resolve } from 'node:path';
import { compileRust } from './compileRust.js';
import { checkBinding } from './bindings.js';

export { rustTaskSource } from './rust.js';

/** Build without source writes. Reject stale generated bindings before packaging. */
export function buildRustTask(input: string, target?: string, cache?: string) {
	const result = compileRust(input, target, cache);
	const source = resolve(input);
	const base = basename(source) === 'Cargo.toml' ? dirname(source) : source;
	if (base.endsWith('.rs') || base.endsWith('.rust'))
		checkBinding(base.replace(/\.(rs|rust)$/, '.ts'), result.bytes);
	return result;
}
