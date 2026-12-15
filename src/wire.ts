import { binaryBudget, binaryKey } from './binary.js';
import { arrays, identifier, scalar } from './primitives.js';

const defaultLimit = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
type Numeric = keyof typeof arrays;
type Shape =
	| { kind: 'tuple'; items: Shape[] }
	| { kind: 'result'; success: Shape; error: Shape }
	| { kind: 'unit' }
	| { kind: 'enum'; variants: [string, Shape | undefined][] }
	| { kind: 'numeric' | 'buffer'; name: Numeric }
	| { kind: 'string' | 'boolean' | 'void' }
	| { kind: 'list' | 'option'; inner: Shape }
	| { kind: 'record'; fields: [string, Shape][] };

function invalid(): never {
	throw new RangeError('Invalid or oversized Rust task value');
}

// Split only at top-level commas. Rust can print nested generics with
// whitespace, trailing commas, and adjacent closing angle brackets.
function argumentsOf(text: string) {
	const parts: string[] = [];
	const stack: string[] = [];
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (c === '<' || c === '(' || c === '[') stack.push(c);
		else if (c === '>' || c === ')' || c === ']') {
			if (stack.pop() !== (c === '>' ? '<' : c === ')' ? '(' : '[')) invalid();
		} else if (c === ',' && !stack.length) {
			if (i === start) invalid();
			parts.push(text.slice(start, i));
			start = i + 1;
		}
	}
	if (stack.length) invalid();
	if (start < text.length) parts.push(text.slice(start));
	return parts;
}
export function parseWire(signature: string) {
	if (
		signature.length > 8192 ||
		!signature.startsWith('@absolutejs/compute:v2|') ||
		!signature.endsWith(';')
	)
		invalid();
	const [, fn, result, ...parts] = signature.slice(0, -1).split('|');
	identifier(fn);
	type Fields = Map<string, string>;
	const records = new Map<string, Fields>();
	const enums = new Set<Fields>();
	const params: Fields = new Map();
	let fields = params;
	for (const part of parts) {
		if (part.startsWith('#') || part.startsWith('!')) {
			const name = identifier(part.slice(1));
			if (
				records.has(name) ||
				Object.hasOwn(arrays, name) ||
				['bool', 'Result', 'Vec', 'Option', 'String', 'str'].includes(name)
			)
				invalid();
			fields = new Map();
			if (part.startsWith('!')) enums.add(fields);
			records.set(name, fields);
			continue;
		}
		const [raw, ty, ...rest] = part.split(':');
		const key = identifier(raw);
		if (
			ty === undefined ||
			(!ty && !enums.has(fields)) ||
			rest.length ||
			fields.has(key)
		)
			invalid();
		fields.set(key, ty);
	}
	if (params.size > 8) invalid();
	let budget = 512;
	function record(fields: Fields, depth: number): Shape {
		if (!fields.size) invalid();
		return {
			kind: 'record',
			fields: Array.from(fields, ([key, ty]) => [key, parse(ty, depth + 1)])
		};
	}
	function parse(token: string, depth = 0): Shape {
		if (depth > 12 || --budget < 0) invalid();
		const name = token.replace(/\s/g, '');
		if (name === 'String' || name === '&str') return { kind: 'string' };
		if (name === 'bool') return { kind: 'boolean' };
		const data = records.get(name);
		if (data && enums.has(data)) {
			if (!data.size || (budget -= data.size) < 0) invalid();
			return {
				kind: 'enum',
				variants: Array.from(data, ([key, ty]) => [
					key,
					ty ? parse(ty, depth + 1) : undefined
				])
			};
		}
		if (data) return record(data, depth);
		const slice = /^&\[(\w+)\]$/.exec(name)?.[1];
		if (slice && Object.hasOwn(arrays, slice))
			return { kind: 'buffer', name: slice as Numeric };
		if (name.startsWith('(') && name.endsWith(')')) {
			const args = argumentsOf(name.slice(1, -1));
			if (!args.length) return { kind: 'unit' };
			if (args.length > 8) invalid();
			if (args.length === 1 && !name.endsWith(',)'))
				return parse(args[0]!, depth + 1);
			return { kind: 'tuple', items: args.map((t) => parse(t, depth + 1)) };
		}
		const generic = /^(Vec|Option|Result)<(.+)>$/.exec(name);
		if (generic) {
			const args = argumentsOf(generic[2]!);
			if (generic[1] === 'Result') {
				if (args.length !== 2) invalid();
				return {
					kind: 'result',
					success: parse(args[0]!, depth + 1),
					error: parse(args[1]!, depth + 1)
				};
			}
			if (args.length !== 1) invalid();
			const inner = parse(args[0]!, depth + 1);
			if (generic[1] === 'Option') {
				if (inner.kind === 'option' || inner.kind === 'unit') invalid();
				return { kind: 'option', inner };
			}
			return inner.kind === 'numeric'
				? { kind: 'buffer', name: inner.name }
				: { kind: 'list', inner };
		}
		scalar(name);
		return { kind: 'numeric', name: name as Numeric };
	}
	const input: Shape =
		params.size === 0
			? { kind: 'void' }
			: params.size === 1
				? parse([...params.values()][0]!)
				: record(params, 0);
	return { input, output: parse(result ?? '') };
}
export function sourceType(shape: Shape): string {
	switch (shape.kind) {
		case 'unit':
			return 'null';
		case 'tuple':
			return '[' + shape.items.map(sourceType).join(', ') + ']';
		case 'enum':
			return shape.variants
				.map(
					([name, item]) =>
						"{ kind: '" +
						name +
						"'" +
						(item ? '; value: ' + sourceType(item) : '') +
						' }'
				)
				.join(' | ');
		case 'result':
			return (
				'{ ok: true; value: ' +
				sourceType(shape.success) +
				' } | { ok: false; error: ' +
				sourceType(shape.error) +
				' }'
			);
		case 'record':
			return (
				'{ ' +
				shape.fields
					.map(([key, ty]) => key + ': ' + sourceType(ty))
					.join('; ') +
				' }'
			);
		case 'option':
			return sourceType(shape.inner) + ' | null';
		case 'list':
			return 'Array<' + sourceType(shape.inner) + '>';
		case 'buffer':
			return arrays[shape.name];
		case 'numeric':
			return scalar(shape.name);
		default:
			return shape.kind;
	}
}

const constructors = {
	i8: Int8Array,
	i16: Int16Array,
	i32: Int32Array,
	i64: BigInt64Array,
	u8: Uint8Array,
	u16: Uint16Array,
	u32: Uint32Array,
	u64: BigUint64Array,
	f32: Float32Array,
	f64: Float64Array
};

// One cursor for both directions. Numeric vectors are aligned to their
// element width. Scalars are packed and may be unaligned.
class Frame {
	offset = 0;
	items = 65536;
	bytes: Uint8Array;
	constructor(
		readonly reply?: Uint8Array,
		readonly limit = defaultLimit
	) {
		this.bytes = reply ?? new Uint8Array(256);
	}
	reserve(size: number, width = 1) {
		const start = Math.ceil(this.offset / width) * width;
		this.offset = start + size;
		if (this.offset > this.limit) invalid();
		if (this.offset > this.bytes.length) {
			if (this.reply) invalid();
			const grown = new Uint8Array(
				Math.min(this.limit, Math.max(this.offset, this.bytes.length * 2))
			);
			grown.set(this.bytes);
			this.bytes = grown;
		}
		return this.bytes.subarray(start, this.offset);
	}
	count(n = 0) {
		const data = this.reserve(4);
		const view = new DataView(data.buffer, data.byteOffset, 4);
		if (this.reply) return view.getUint32(0, true);
		if (n > this.limit) invalid();
		view.setUint32(0, n, true);
		return n;
	}
	value(shape: Shape, v?: unknown): unknown {
		switch (shape.kind) {
			case 'unit': {
				if (!this.reply && v !== null) invalid();
				if (this.value({ kind: 'boolean' }, false)) invalid();
				return null;
			}
			case 'tuple': {
				if (this.reply) return shape.items.map((item) => this.value(item));
				if (!Array.isArray(v) || v.length !== shape.items.length) invalid();
				shape.items.forEach((item, i) => this.value(item, v[i]));
				return;
			}
			case 'result': {
				if (this.reply) {
					const ok = this.value({ kind: 'boolean' });
					return ok
						? { ok: true, value: this.value(shape.success) }
						: { ok: false, error: this.value(shape.error) };
				}
				if (!v || typeof v !== 'object' || !Object.hasOwn(v, 'ok')) invalid();
				const obj = v as Record<string, unknown>;
				const ok = this.value({ kind: 'boolean' }, obj.ok);
				const key = ok ? 'value' : 'error';
				if (
					!Object.hasOwn(obj, key) ||
					Object.hasOwn(obj, ok ? 'error' : 'value')
				)
					invalid();
				this.value(ok ? shape.success : shape.error, obj[key]);
				return;
			}
			case 'enum': {
				if (this.reply) {
					const entry = shape.variants[this.count()];
					if (!entry) invalid();
					const [kind, item] = entry;
					return item ? { kind, value: this.value(item) } : { kind };
				}
				if (!v || typeof v !== 'object' || !Object.hasOwn(v, 'kind')) invalid();
				const obj = v as Record<string, unknown>;
				const tag = shape.variants.findIndex(([name]) => name === obj.kind);
				if (tag < 0) invalid();
				const item = shape.variants[tag]![1];
				if (!!item !== Object.hasOwn(v, 'value')) invalid();
				this.count(tag);
				if (item) this.value(item, obj.value);
				return;
			}
			case 'void':
				return;
			case 'boolean': {
				const data = this.reserve(1);
				if (!this.reply) {
					if (typeof v !== 'boolean') invalid();
					data[0] = Number(v);
				}
				if (data[0]! > 1) invalid();
				return !!data[0];
			}
			case 'option':
				return this.value({ kind: 'boolean' }, v !== null)
					? this.value(shape.inner, v)
					: null;
			case 'string': {
				if (this.reply) return decoder.decode(this.reserve(this.count()));
				if (typeof v !== 'string' || v.length > this.limit || !v.isWellFormed())
					invalid();
				encoder.encodeInto(v, this.reserve(this.count(Buffer.byteLength(v))));
				return;
			}
			case 'buffer': {
				const C = constructors[shape.name];
				if (this.reply) {
					const length = this.count();
					const data = this.reserve(
						length * C.BYTES_PER_ELEMENT,
						C.BYTES_PER_ELEMENT
					);
					return new C(data.slice().buffer);
				}
				if (!(v instanceof C) || v.buffer instanceof SharedArrayBuffer)
					invalid();
				this.count(v.length);
				this.reserve(v.byteLength, C.BYTES_PER_ELEMENT).set(
					new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
				);
				return;
			}
			case 'numeric': {
				const C = constructors[shape.name];
				const data = this.reserve(C.BYTES_PER_ELEMENT);
				if (this.reply) return new C(data.slice().buffer)[0];
				const temp = new C(1);
				if (typeof v !== scalar(shape.name)) invalid();
				temp[0] = v as number | bigint;
				if (
					shape.name.startsWith('f') ? !Number.isFinite(temp[0]) : temp[0] !== v
				)
					invalid();
				data.set(new Uint8Array(temp.buffer));
				return;
			}
			case 'list': {
				if (!this.reply && !Array.isArray(v)) invalid();
				const length = this.count(this.reply ? 0 : (v as unknown[]).length);
				if ((this.items -= length) < 0) invalid();
				if (this.reply)
					return Array.from({ length }, () => this.value(shape.inner));
				for (const entry of v as unknown[]) this.value(shape.inner, entry);
				return;
			}
			case 'record': {
				if (this.reply)
					return Object.fromEntries(
						shape.fields.map(([key, ty]) => [key, this.value(ty)])
					);
				if (!v || typeof v !== 'object') invalid();
				for (const [key, ty] of shape.fields) {
					if (!Object.hasOwn(v, key)) invalid();
					this.value(ty, (v as Record<string, unknown>)[key]);
				}
			}
		}
	}
}

type Symbols = {
	abs_v2_run: (request: Uint8Array, length: number) => number;
	abs_v2_take: (dest: Uint8Array | null, length: number) => number;
};
export function makeWire<Output>(signature: string) {
	const { input, output } = parseWire(signature);
	const prefix = encoder.encode(signature);
	return (symbols: Symbols, value: unknown): Output => {
		const mode = Reflect.get(globalThis, binaryKey);
		const bounded =
			mode !== undefined &&
			input.kind === 'buffer' &&
			input.name === 'u8' &&
			output.kind === 'buffer' &&
			output.name === 'u8';
		const budget = bounded ? binaryBudget(mode) : undefined;
		const limit = budget === undefined ? defaultLimit : budget + 4;
		const request = new Frame(
			undefined,
			budget === undefined ? defaultLimit : limit + prefix.length + 4
		);
		if (bounded) request.reserve(4).set([0, mode, 0, 0]);
		request.reserve(prefix.length).set(prefix);
		request.value(input, value);
		const n = symbols.abs_v2_run(request.bytes, request.offset);
		let bytes: Uint8Array;
		try {
			if (!Number.isInteger(n) || n <= 0 || n > limit) invalid();
			bytes = new Uint8Array(n);
		} catch (error) {
			symbols.abs_v2_take(null, 0);
			throw error;
		}
		// take drops the allocation before any potentially throwing decoding.
		if (symbols.abs_v2_take(bytes, n) !== 1) invalid();
		// A dedicated byte reply already owns its frame. Large responses
		// leave the worker in fragments so the prefix never escapes over IPC.
		if (bounded && n > 1024 ** 2 + 4) {
			if (new DataView(bytes.buffer).getUint32(0, true) !== n - 4) invalid();
			return bytes.subarray(4) as Output;
		}
		const reply = new Frame(bytes, limit);
		const result = reply.value(output);
		if (reply.offset !== n) invalid();
		return result as Output;
	};
}
