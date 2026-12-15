import type { SharedSlot } from './shared.js';
// A process slot runs one job at a time. Keep at most one IPC fragment
// outstanding and never send a view backed by the whole payload.
export const MiB = 1024 ** 2;
export const binaryKey = Symbol.for('absolutejs.compute.binaryMiB');
export function binaryBudget(value: number) {
	if (!Number.isInteger(value) || value < 1 || value > 64)
		throw new RangeError('binaryMiB must be an integer from 1 to 64');
	return value * MiB;
}
export function checkBytes(
	value: unknown,
	limit: number
): asserts value is Uint8Array {
	if (
		!(value instanceof Uint8Array) ||
		value.buffer instanceof SharedArrayBuffer
	)
		throw new TypeError('Expected a private Uint8Array');
	if (value.byteLength > limit)
		throw new RangeError('Payload exceeds binaryMiB');
}
type Packet = {
	id: number;
	binaryMiB?: number;
	input?: unknown;
	value?: unknown;
	ok?: boolean;
};
type Part = {
	fragment: 'start' | 'next' | 'ack' | 'shared';
	job: number;
	offset: number;
	chunk?: Uint8Array;
	total?: number;
	header?: Packet;
};
const size = MiB;
export function binaryChannel(
	write: (message: unknown) => void,
	key: 'input' | 'value',
	shared?: SharedSlot
) {
	const receiving = key === 'input' ? 'value' : 'input';
	let tx:
		| { id: number; data: Uint8Array; offset: number; scratch: Uint8Array }
		| undefined;
	let rx: { header: Packet; data: Uint8Array; offset: number } | undefined;
	let active: { id: number; limit: number } | undefined;
	function clear() {
		tx = rx = active = undefined;
	}
	function invalid(): never {
		clear();
		throw new Error('Invalid binary IPC sequence');
	}
	function send(message: unknown) {
		const packet = message as Packet;
		if (key === 'input' && packet?.binaryMiB !== undefined) {
			if (active) invalid();
			active = { id: packet.id, limit: binaryBudget(packet.binaryMiB) };
		}
		if (!active) return write(message);
		if (active.id !== packet.id || tx || rx) invalid();
		if (key === 'value' && !packet.ok) {
			clear();
			return write(message);
		}
		const data = packet[key];
		checkBytes(data, active.limit);
		if (key === 'value') active = undefined;
		if (data.length <= size) {
			return write(
				data.buffer.byteLength === data.length
					? message
					: { ...packet, [key]: new Uint8Array(data) }
			);
		}
		const header = { ...packet };
		delete header[key];
		if (shared?.enabled) {
			return shared.put(data).then((sent) => {
				if (sent)
					write({
						fragment: 'shared',
						header,
						job: packet.id,
						total: data.length,
						offset: 0
					});
				else fragments(packet, data, header);
			});
		}
		fragments(packet, data, header);
	}
	function fragments(packet: Packet, data: Uint8Array, header: Packet) {
		tx = {
			id: packet.id,
			data,
			offset: size,
			scratch: new Uint8Array(data.subarray(0, size))
		};
		write({
			fragment: 'start',
			job: packet.id,
			offset: 0,
			total: data.length,
			header,
			chunk: tx.scratch
		});
	}
	function receive(raw: unknown): unknown {
		if (!raw || typeof raw !== 'object' || (key === 'input' && !active))
			return raw;
		if (!('fragment' in raw)) {
			const packet = raw as Packet;
			if (key === 'value' && packet.binaryMiB !== undefined) {
				if (active || tx || rx) invalid();
				active = { id: packet.id, limit: binaryBudget(packet.binaryMiB) };
				checkBytes(packet.input, Math.min(size, active.limit));
			} else if (key === 'input' && active) {
				if (packet.id !== active.id || rx || tx) invalid();
				if (packet.ok) checkBytes(packet.value, Math.min(size, active.limit));
				clear();
			}
			return raw;
		}
		const { fragment, job, offset, header, total, chunk } = raw as Part;
		if (fragment === 'ack') {
			if (!tx || job !== tx.id || offset !== tx.offset) invalid();
			// An ACK guarantees the receiver has copied the preceding fragment.
			const view = tx.data.subarray(offset, offset + size);
			const part =
				view.length === size ? tx.scratch : new Uint8Array(view.length);
			part.set(view);
			tx.offset += part.length;
			if (tx.offset === tx.data.length) tx = undefined;
			write({ fragment: 'next', job, offset, chunk: part });
			return;
		}
		if (fragment === 'start' || fragment === 'shared') {
			if (
				rx ||
				tx ||
				!header ||
				header.id !== job ||
				offset !== 0 ||
				!total ||
				!Number.isSafeInteger(total) ||
				total <= size
			)
				invalid();
			if (key === 'value') {
				if (active || header.binaryMiB === undefined) invalid();
				active = { id: job, limit: binaryBudget(header.binaryMiB) };
			}
			if (!active || active.id !== job || total > active.limit) invalid();
			if (fragment === 'shared') {
				if (!shared?.enabled) invalid();
				return shared.take(total).then((data) => {
					if (key === 'input') clear();
					return { ...header, [receiving]: data };
				});
			}
			rx = { header, data: new Uint8Array(total), offset: 0 };
		} else if (fragment !== 'next') invalid();
		if (
			!rx ||
			rx.header.id !== job ||
			offset !== rx.offset ||
			!(chunk instanceof Uint8Array) ||
			chunk.length !== Math.min(size, rx.data.length - offset)
		)
			invalid();
		rx.data.set(chunk, offset);
		rx.offset += chunk.length;
		if (rx.offset < rx.data.length) {
			write({ fragment: 'ack', job, offset: rx.offset });
			return;
		}
		const result = { ...rx.header, [receiving]: rx.data };
		rx = undefined;
		if (key === 'input') clear();
		return result;
	}
	return { send, receive, clear };
}
