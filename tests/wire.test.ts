import { expect, test } from 'bun:test';
import { makeWire, parseWire } from '../src/wire';
const prefix = '@absolutejs/compute:v2|echo|';
test('reject recursive, ambiguous, and unsafe schemas', () => {
	for (const spec of [
		'A|#A|a:Vec<A>',
		'A|#A|x:String|x:u8',
		'Option<Option<bool>>',
		'Option<()>',
		'Result<u8>',
		'Result<u8,String,bool>',
		'(u8,,u32)',
		'(u8,Vec<u32)',
		'A|!A|Foo:|Foo:String',
		'A|!A|Foo:A',
		'A|!A|__proto__:String',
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

test('invalid tags, tuple lengths and result discriminants fail closed', () => {
	const invoke = makeWire(
		prefix + 'Choice|value:Result<(u8,String),Choice>|!Choice|One:|Two:u32;'
	);
	let calls = 0;
	const symbols = {
		abs_v2_run: () => {
			calls++;
			return 4;
		},
		abs_v2_take: (dest: Uint8Array | null) => {
			dest![0] = 2;
			return 1;
		}
	};
	for (const invalid of [
		{ ok: true, value: [1] },
		{ ok: 1, value: [1, 'a'] },
		{ ok: false, error: { kind: 'Two' } },
		{ ok: false, error: { kind: 'One', value: 1 } },
		{ ok: true, error: null, value: [1, 'a'] }
	]) {
		expect(() => invoke(symbols, invalid)).toThrow();
	}
	expect(calls).toBe(0);
	expect(() =>
		invoke(symbols, { ok: false, error: { kind: 'One' } })
	).toThrow();
	expect(calls).toBe(1);
});
