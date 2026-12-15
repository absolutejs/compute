import { binaryBudget, binaryKey } from './binary.js';
import { arrays, identifier, scalar } from './primitives.js';

const defaultLimit = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
type Numeric = keyof typeof arrays;
type Shape =
	| { kind: 'numeric' | 'buffer'; name: Numeric }
	| { kind: 'string' | 'boolean' | 'void' }
	| { kind: 'list' | 'option'; inner: Shape }
	| { kind: 'record'; fields: [string, Shape][] };

function invalid(): never {
	throw new RangeError('Invalid or oversized Rust task value');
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
	const params: Fields = new Map();
	let fields = params;
	for (const part of parts) {
		if (part.startsWith('#')) {
			const name = identifier(part.slice(1));
			if (
				records.has(name) ||
				Object.hasOwn(arrays, name) ||
				['bool', 'Vec', 'Option', 'String', 'str'].includes(name)
			)
				invalid();
			fields = new Map();
			records.set(name, fields);
			continue;
		}
		const [raw, ty, ...rest] = part.split(':');
		const key = identifier(raw);
		if (!ty || rest.length || fields.has(key)) invalid();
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
		if (data) return record(data, depth);
		const slice = /^&\[(\w+)\]$/.exec(name)?.[1];
		if (slice && Object.hasOwn(arrays, slice))
			return { kind: 'buffer', name: slice as Numeric };
		const generic = /^(Vec|Option)<(.+)>$/.exec(name);
		if (generic) {
			const inner = parse(generic[2]!, depth + 1);
			if (generic[1] === 'Option') {
				if (inner.kind === 'option') invalid();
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
