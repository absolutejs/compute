import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { filename, nativeLibrary, verifyNativeLibrary } from '../src/native';

test('rejects wrong architecture, truncated data and unsupported platforms before loading', () => {
	const dir = mkdtempSync(join(tmpdir(), 'compute-header-'));
	try {
		const folder = join(dir, 'sum.native');
		mkdirSync(folder);
		for (const target of [
			'x86_64-unknown-linux-gnu',
			'aarch64-apple-darwin',
			'x86_64-pc-windows-msvc'
		]) {
			const path = join(folder, filename(target));
			const header = Buffer.alloc(256);
			if (target.includes('linux')) {
				header.set([127, 69, 76, 70, 2, 1]);
				header[16] = 3;
				header[18] = 62;
			} else if (target.includes('darwin')) {
				header.writeUInt32LE(0xfeedfacf, 0);
				header.writeUInt32LE(0x100000c, 4);
				header[12] = 6;
			} else {
				header.write('MZ');
				header[60] = 128;
				header.write('PE', 128);
				header.writeUInt16LE(0x8664, 132);
				header[151] = 32;
				header.writeUInt16LE(0x20b, 152);
			}
			writeFileSync(path, header);
			expect(nativeLibrary(dir, 'sum', target)).toBe(path);
			const wrong = target.startsWith('aarch64')
				? target.replace('aarch64', 'x86_64')
				: target.replace('x86_64', 'aarch64');
			expect(() => verifyNativeLibrary(path, wrong)).toThrow('Incompatible');
			writeFileSync(path, header.subarray(0, 10));
			expect(() => verifyNativeLibrary(path, target)).toThrow('Incompatible');
		}
		expect(() => filename('../anywhere')).toThrow('Unsupported');
		expect(() => nativeLibrary(dir, '../sum')).toThrow('Invalid task');
		expect(() => nativeLibrary(dir, 'other')).toThrow('Missing native build');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('build tools reject unsupported targets and missing sources before compiling', async () => {
	const { buildRustTask } = await import('../src/build');
	expect(() => buildRustTask('absent.rs', 'unknown')).toThrow('Unsupported Rust target');
	expect(() => buildRustTask('absent.rs')).toThrow('regular Rust task source');
});
