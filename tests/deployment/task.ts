import { isMainThread } from 'node:worker_threads';
import { defineTask } from '../../src';

export default defineTask(
	import.meta.url,
	async ({ n, hold }: { n: number; hold?: string }) => {
		if (isMainThread) throw Error('Expected a worker thread');
		if (hold) {
			await Bun.write(hold + '.started', 'ready');
			const deadline = Date.now() + 15000;
			while (!(await Bun.file(hold).exists())) {
				if (Date.now() > deadline) throw Error('Worker gate timed out');
				await Bun.sleep(10);
			}
		}
		return n * 2;
	}
);
