export const arrays = {
	i8: 'Int8Array',
	u8: 'Uint8Array',
	i16: 'Int16Array',
	u16: 'Uint16Array',
	i32: 'Int32Array',
	u32: 'Uint32Array',
	i64: 'BigInt64Array',
	u64: 'BigUint64Array',
	f32: 'Float32Array',
	f64: 'Float64Array'
};
export function scalar(kind: string) {
	if (kind === 'bool') return 'boolean';
	if (!Object.hasOwn(arrays, kind))
		throw Error('Unsupported Rust binding type: ' + kind);
	return kind === 'i64' || kind === 'u64' ? 'bigint' : 'number';
}
export function identifier(name: string | undefined) {
	if (
		!name ||
		!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(name) ||
		name === '__proto__'
	)
		throw Error('Expected a Rust identifier of up to 64 ASCII characters');
	return name;
}
