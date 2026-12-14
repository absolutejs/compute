import { parentPort } from 'node:worker_threads';

const port = parentPort!;
port.on('message', async ({ id, url, input, measure }) => {
	let executionMs: number | undefined;
	try {
		const task = (await import(url)).default;
		if (task?.url !== url || typeof task.execute !== 'function')
			throw new TypeError(
				'Default-export one defineTask(import.meta.url, handler) per module'
			);
		const started = measure ? performance.now() : 0;
		let value;
		try {
			value = await task.execute(input);
		} finally {
			if (measure) executionMs = performance.now() - started;
		}
		port.postMessage({ id, ok: true, value, executionMs });
	} catch (error) {
		const e = error instanceof Error ? error : new Error(String(error));
		port.postMessage({
			id,
			ok: false,
			executionMs,
			message: e.message,
			name: e.name,
			stack: e.stack
		});
	}
});
