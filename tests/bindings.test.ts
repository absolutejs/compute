import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bindingSource, planBinding } from '../src/bindings';

test('the bridge accepts only fixed-width types and safe identifiers', () => {
	for (const signature of [
		'a|String',
		'a|i32|count:usize',
		'a|u8|data:&bool',
		'a|i8|data:*u8',
		'a|i32|flag:bool|values:&i32',
		'a|f64|x:i32|x:i32',
		'a|constructor',
		'a|bool|__proto__:i32',
		'a|u32|x);throw Error():f32',
		'a|f32|x:__proto__',
		'a|i32|x:i32|a:i32|b:i32|c:i32|d:i32|e:i32|f:i32|g:i32|h:i32'
	])
		expect(() => bindingSource('score.ts', signature)).toThrow();
	for (const kind of [
		'i8',
		'u8',
		'i16',
		'u16',
		'i32',
		'u32',
		'f32',
		'f64',
		'i64',
		'u64'
	]) {
		const { text, spec } = bindingSource(
			'score.ts',
			'score|' + kind + '|parts:&' + kind + '|weight:' + kind
		);
		expect(Object.values(spec)[0]).toEqual({
			args: ['ptr', 'u32', kind],
			returns: kind
		});
		expect(text).toContain(
			'Output = ' + (['i64', 'u64'].includes(kind) ? 'bigint' : 'number')
		);
	}
});

test('generation rejects missing or ambiguous metadata and concurrent edits', () => {
	const root = mkdtempSync(join(tmpdir(), 'compute-bind-'));
	try {
		const task = join(root, 'score.ts');
		const initial = bindingSource(task, 'score|bool|weight:i32').text;
		writeFileSync(task, initial);
		const data = '@absolutejs/compute:v1|score|i32|weight:u32;';
		for (const invalid of ['', data + data, data.slice(0, -1)])
			expect(() => planBinding(task, Buffer.from(invalid))).toThrow();
		const plan = planBinding(task, Buffer.from(data));
		expect(plan).toBeDefined();
		writeFileSync(task, '// manually replaced');
		expect(() => plan?.write()).toThrow('changed');
		expect(readFileSync(task, 'utf8')).toBe('// manually replaced');
		expect(planBinding(task, Buffer.from(data))).toBeUndefined();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
