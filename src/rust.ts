import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { filename } from './native.js';

export function rustCommand(input: string, target: string, out: string) {
	const source = resolve(input);
	filename(target);
	if (
		!source.endsWith('.rs') ||
		!lstatSync(source, { throwIfNoEntry: false })?.isFile()
	)
		throw Error('Expected a regular Rust task source: ' + source);
	if (!Bun.which('rustc'))
		throw Error('Install rustc to build ' + source + ' for ' + target);
	return [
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
	];
}
