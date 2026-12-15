import { expect, test } from 'bun:test';
import { makeWire, parseWire } from '../src/wire';
const prefix = '@absolutejs/compute:v2|echo|';
test('reject recursive, ambiguous, and unsafe schemas', () => {
	for (const spec of [
		'A|#A|a:Vec<A>',
		'A|#A|x:String|x:u8',
		'Option<Option<bool>>',
		'usize',
		'Vec<*u8>',
		'A|#A|__proto__:String',
		'Vec<constructor>'
	])
		expect(() => parseWire(prefix + spec + ';')).toThrow();
});
test('invalid inputs fail before FFI', () => {
	const invoke = makeWire(
		prefix + 'String|data:Vec<u8>|text:String|id:u64|names:Vec<String>;'
	);
	let calls = 0;
	const symbols = { abs_v2_run: () => ++calls, abs_v2_take: () => 1 };
	const input = { data: new Uint8Array(), text: '', id: 1n, names: [] };
	for (const change of [
		{ id: -1n },
		{ id: 2n ** 64n },
		{ id: 1 },
		{ text: '\ud800' },
		{ data: new Uint8Array(new SharedArrayBuffer(2)) },
		{ names: new Array(65537) },
		{ data: new Uint8Array(16777216) }
	]) {
		expect(() => invoke(symbols, { ...input, ...change })).toThrow();
	}
	expect(calls).toBe(0);
});
test('release oversized, malformed and truncated replies exactly once', () => {
	const invoke = makeWire(prefix + 'String;');
	for (const bytes of [
		null,
		[1, 0, 0, 0, 255],
		[2, 0, 0, 0, 65],
		[0, 0, 0, 0, 1]
	]) {
		let takes = 0;
		expect(() =>
			invoke(
				{
					abs_v2_run: () => bytes?.length ?? 0xffffffff,
					abs_v2_take: (dest, n) => {
						takes++;
						expect(n).toBe(bytes?.length ?? 0);
						if (bytes) dest!.set(bytes);
						else expect(dest).toBeNull();
						return 1;
					}
				},
				undefined
			)
		).toThrow();
		expect(takes).toBe(1);
	}
});
