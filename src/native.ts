import { openSync, closeSync, readSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

// Keep the Rust target in the filename. A Linux ELF header alone cannot
// distinguish glibc and musl, or certify the installed system libraries.
const triples =
	/^(x86_64|aarch64)-(unknown-linux-(gnu|musl)|apple-darwin|pc-windows-msvc)$/;
export function hostTarget() {
	const cpu =
		process.arch === 'x64'
			? 'x86_64'
			: process.arch === 'arm64'
				? 'aarch64'
				: null;
	if (!cpu) throw Error('Unsupported native CPU ' + process.arch);
	switch (process.platform) {
		case 'darwin':
			return cpu + '-apple-darwin';
		case 'win32':
			return cpu + '-pc-windows-msvc';
		case 'linux': {
			const report = process.report.getReport() as {
				header?: { glibcVersionRuntime?: string };
			};
			return (
				cpu +
				'-unknown-linux-' +
				(report.header?.glibcVersionRuntime ? 'gnu' : 'musl')
			);
		}
		default:
			throw Error('Unsupported native OS ' + process.platform);
	}
}
export function filename(target: string) {
	if (!triples.test(target)) throw Error('Unsupported Rust target: ' + target);
	return (
		target +
		(target.includes('linux')
			? '.so'
			: target.endsWith('darwin')
				? '.dylib'
				: '.dll')
	);
}
function matches(bytes: Buffer, target: string) {
	const arm = target.startsWith('aarch64-');
	if (target.includes('linux'))
		return (
			bytes.length >= 64 &&
			bytes.readUInt32BE(0) === 0x7f454c46 &&
			bytes[4] === 2 &&
			bytes[5] === 1 &&
			bytes.readUInt16LE(16) === 3 &&
			bytes.readUInt16LE(18) === (arm ? 183 : 62)
		);
	if (target.endsWith('darwin'))
		return (
			bytes.length >= 32 &&
			bytes.readUInt32LE(0) === 0xfeedfacf &&
			bytes.readUInt32LE(4) === (arm ? 0x100000c : 0x1000007) &&
			bytes.readUInt32LE(12) === 6
		);
	if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return false;
	const pe = bytes.readUInt32LE(60);
	return (
		pe >= 64 &&
		pe + 26 <= bytes.length &&
		bytes.readUInt32LE(pe) === 0x4550 &&
		bytes.readUInt16LE(pe + 4) === (arm ? 0xaa64 : 0x8664) &&
		(bytes.readUInt16LE(pe + 22) & 0x2000) !== 0 &&
		bytes.readUInt16LE(pe + 24) === 0x20b
	);
}
/** Inspect one thin shared library, without loading it. */
export function verifyNativeLibrary(path: string, target = hostTarget()) {
	filename(target);
	if (!lstatSync(path).isFile())
		throw Error('Expected a regular native library: ' + path);
	const fd = openSync(path, 'r');
	try {
		const header = Buffer.alloc(8192);
		if (
			!matches(
				header.subarray(0, readSync(fd, header, 0, header.length, 0)),
				target
			)
		)
			throw Error('Incompatible native library for ' + target + ': ' + path);
	} finally {
		closeSync(fd);
	}
	return path;
}
/** Use a constant task name selected by application code. */
export function nativeLibrary(
	directory: string,
	name: string,
	target = hostTarget()
) {
	if (!/^[a-zA-Z][\w-]*$/.test(name)) throw Error('Invalid task name');
	const dev = Reflect.get(globalThis, Symbol.for('absolutejs.compute.binding'));
	if (dev?.task === join(directory, name + '.ts') && target === hostTarget())
		return verifyNativeLibrary(dev.path, target);
	const folder = join(directory, name + '.native');
	const path = join(folder, filename(target));
	if (
		!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() ||
		!lstatSync(path, { throwIfNoEntry: false })
	)
		throw Error('Missing native build for ' + target + ': ' + path);
	return verifyNativeLibrary(path, target);
}
export { makeWire } from './wire.js';
