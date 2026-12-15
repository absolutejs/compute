import {
	openSync,
	closeSync,
	fstatSync,
	statfsSync,
	readSync,
	writeSync,
	ftruncateSync
} from 'node:fs';

// One anonymous tmpfs object per process slot. Only a size and job ID cross
// IPC. Each peer finishes copying and releases the pages before dispatch.
export class SharedSlot {
	private closed = false;
	enabled = true;
	private sent = 0;
	private received = 0;
	stats() {
		return { sentBytes: this.sent, receivedBytes: this.received };
	}
	constructor(readonly fd: number) {}
	close() {
		if (this.closed) return;
		this.closed = true;
		closeSync(this.fd);
	}
	private async copy(data: Uint8Array, writing: boolean) {
		let offset = 0;
		while (offset < data.length) {
			if (this.closed) throw Error('Closed shared memory slot');
			const length = Math.min(2 * 1024 ** 2, data.length - offset);
			const n = writing
				? writeSync(this.fd, data, offset, length, offset)
				: readSync(this.fd, data, offset, length, offset);
			if (!n) throw Error('Incomplete shared memory transfer');
			offset += n;
			// Let network events, deadlines and cancellation run between slices.
			if (offset < data.length)
				await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}
	async put(data: Uint8Array) {
		try {
			await this.copy(data, true);
			this.sent += data.length;
			return true;
		} catch (error) {
			if (this.closed) throw error;
			ftruncateSync(this.fd, 0);
			// Quota pressure can change mid-write. No receiver was notified yet.
			return false;
		}
	}
	async take(n: number) {
		if (this.closed || fstatSync(this.fd).size !== n)
			throw Error('Invalid shared memory length');
		const data = new Uint8Array(n);
		try {
			await this.copy(data, false);
			this.received += data.length;
			return data;
		} finally {
			if (!this.closed) ftruncateSync(this.fd, 0);
		}
	}
}
export function sharedSlot() {
	if (process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch))
		return;
	try {
		if (statfsSync('/dev/shm').type !== 0x01021994) return;
		// Linux O_TMPFILE | O_RDWR. No path to race, persist, or clean up.
		return new SharedSlot(openSync('/dev/shm', 0x410002, 0o600));
	} catch {
		return;
	}
}
export function inheritedSlot() {
	if (process.env.ABSOLUTE_COMPUTE_SHM !== '1') return;
	delete process.env.ABSOLUTE_COMPUTE_SHM;
	try {
		const stat = fstatSync(3);
		if (stat.isFile() && stat.nlink === 0 && stat.size === 0)
			return new SharedSlot(3);
	} catch {}
}
