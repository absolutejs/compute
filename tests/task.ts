import { defineTask } from '../src/index';
import { isMainThread } from 'node:worker_threads';
export default defineTask(
	import.meta.url,
	async (data: {
		n: number;
		wait?: number;
		exit?: boolean;
		buffer?: ArrayBuffer;
	}) => {
		if (isMainThread) throw Error('ran inline');
		if (data.exit) process.exit(1);
		if (data.wait) await Bun.sleep(data.wait);
		if (data.n < 0) throw new RangeError('negative');
		return { answer: data.n * 2 + (data.buffer?.byteLength ?? 0) };
	}
);
